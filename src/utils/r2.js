/**
 * R2 key lookup, conditional GET, and reserved-skipping listing helpers.
 */

import { RESERVED_KEY_PREFIXES, isReservedKey } from '../config/constants.js';

/** R2 returns at most 1000 keys per `list` call. */
export const R2_LIST_PAGE_SIZE = 1000;

/**
 * Keys to try for a public GET. Pathname may still be percent-encoded, and some
 * older objects were stored percent-encoded. Reserved keys are never returned as
 * candidates, regardless of encoding.
 * @param {Request} request
 * @param {string} decodedPath
 * @returns {string[]}
 */
export function r2KeyCandidates(request, decodedPath) {
	const keys = [];
	const add = (key) => {
		if (!key || isReservedKey(key) || keys.includes(key)) return;
		keys.push(key);
	};

	add(decodedPath);
	try {
		add(decodeURIComponent(decodedPath));
	} catch {
		// malformed percent-encoding
	}

	const rawPath = request.url
		.replace(/^https?:\/\/[^/]+/i, '')
		.split('?')[0]
		.split('#')[0]
		.replace(/^\/+/, '');
	add(rawPath);

	return keys;
}

/**
 * Conditional headers for R2 `onlyIf` (If-None-Match / If-Match / If-Modified-Since).
 * @param {Request} request
 * @returns {{ onlyIf?: Headers }}
 */
export function r2GetOptions(request) {
	const onlyIf = new Headers();
	for (const name of ['If-Match', 'If-None-Match', 'If-Modified-Since', 'If-Unmodified-Since']) {
		const value = request.headers.get(name);
		if (value) onlyIf.set(name, value);
	}
	return [...onlyIf.keys()].length ? { onlyIf } : {};
}

/**
 * R2 returns an object without `body` when `onlyIf` preconditions fail.
 * @param {R2Object|R2ObjectBody|null|undefined} object
 * @returns {object is R2ObjectBody}
 */
export function hasR2Body(object) {
	return Boolean(object && 'body' in object);
}

/**
 * Map a failed R2 `onlyIf` GET to an HTTP status.
 * R2 omits the body for any failed condition; Cloudflare's sample uses 412 for all of them.
 * RFC 9110: If-None-Match / If-Modified-Since → 304; If-Match / If-Unmodified-Since → 412.
 * @param {Request} request
 * @returns {304|412}
 */
export function failedOnlyIfStatus(request) {
	if (request.headers.has('If-Match') || request.headers.has('If-Unmodified-Since')) {
		return 412;
	}
	return 304;
}

/**
 * @param {R2Bucket} bucket
 * @param {Request} request
 * @param {string} decodedPath
 * @returns {Promise<{ object: R2Object|R2ObjectBody|null, key: string }>}
 */
export async function getR2Object(bucket, request, decodedPath) {
	const options = r2GetOptions(request);
	for (const key of r2KeyCandidates(request, decodedPath)) {
		const object = await bucket.get(key, options);
		if (object) return { object, key };
	}
	return { object: null, key: decodedPath };
}

/**
 * @param {R2Bucket} bucket
 * @param {Request} request
 * @param {string} decodedPath
 * @returns {Promise<{ object: R2Object|null, key: string }>}
 */
export async function headR2Object(bucket, request, decodedPath) {
	for (const key of r2KeyCandidates(request, decodedPath)) {
		const object = await bucket.head(key);
		if (object) return { object, key };
	}
	return { object: null, key: decodedPath };
}

/**
 * Upper bound for a reserved prefix ending in `/`, strictly greater than every
 * key under `<prefix>` and strictly less than `<name>0` (so adjacent non-reserved
 * keys are never skipped).
 * @param {string} key
 * @returns {string|null}
 */
export function reservedSkipCursor(key) {
	const prefix = RESERVED_KEY_PREFIXES.find((reserved) => key.startsWith(reserved));
	return prefix ? `${prefix}\uffff` : null;
}

/**
 * Walk user-visible objects under `prefix` up to `maxPages` R2 list calls.
 *
 * When listing the whole bucket (`!prefix`), `_cdn/` sorts alphabetically BEFORE
 * all lowercase client prefixes (`'_'` = 95 < `'a'` = 97). Rather than burning
 * pages scanning thousands of `_cdn/activity/`, `_cdn/versions/`, and `_cdn/analytics/`
 * objects, this jumps straight past any reserved subtree in O(1) via `startAfter`.
 *
 * @param {R2Bucket} bucket
 * @param {{ prefix?: string, maxPages?: number, include?: Array<'httpMetadata'|'customMetadata'> }} [options]
 * @returns {Promise<{ objects: R2Object[], scanned: number, truncated: boolean }>}
 */
export async function listNonReservedObjects(bucket, options = {}) {
	const prefix = options.prefix || '';
	const maxPages = options.maxPages ?? 20;
	const include = options.include;

	const objects = [];
	let scanned = 0;
	let cursor;
	let startAfter;

	for (let page = 0; page < maxPages; page++) {
		/** @type {R2ListOptions} */
		const listOptions = {
			prefix: prefix || undefined,
			limit: R2_LIST_PAGE_SIZE,
		};
		if (cursor) listOptions.cursor = cursor;
		if (startAfter) listOptions.startAfter = startAfter;
		if (include) listOptions.include = include;

		const result = await bucket.list(listOptions);
		scanned += result.objects.length;

		for (const object of result.objects) {
			if (!isReservedKey(object.key)) {
				objects.push(object);
			}
		}

		if (!result.truncated) {
			return { objects, scanned, truncated: false };
		}

		const lastKey = result.objects[result.objects.length - 1]?.key || '';
		const skipTo = !prefix && lastKey ? reservedSkipCursor(lastKey) : null;
		if (skipTo) {
			cursor = undefined;
			startAfter = skipTo;
		} else {
			cursor = result.cursor;
			startAfter = undefined;
		}
	}

	return { objects, scanned, truncated: true };
}
