/**
 * R2 object storage. HTTP handlers and CdnObjects adapt these results to status codes / RPC errors.
 *
 * Every entry point takes a `Scope` and checks it here rather than in the
 * adapters, so the HTTP API and the RPC entrypoint enforce the same rules.
 */

import {
	CONTENT_TYPES,
	DEFAULT_CDN_ORIGIN,
	IMMUTABLE_CACHE_CONTROL,
	MAX_OBJECT_KEY_BYTES,
	MUTABLE_CACHE_CONTROL,
	fileExtension,
	isReservedKey,
} from '../config/constants.js';
import { isImmutableCacheControl } from '../utils/cache.js';
import { analyticsKeysFor } from '../utils/files.js';
import { purgeObjectKey } from '../utils/purge.js';
import { reservedSkipCursor } from '../utils/r2.js';
import { VERSION_ID, moveVersions, pruneVersions, recordActivity, snapshotVersion, versionKey } from './history.js';
import { ALL_PREFIXES, scopeAllows } from './scopes.js';

export { isReservedKey };

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const UTF8 = new TextEncoder();

/**
 * @param {string} path
 * @returns {string|null}
 */
export function normalizeObjectKey(path) {
	if (!path || typeof path !== 'string') return null;
	if (CONTROL_CHARS.test(path)) return null;
	const cleaned = path.replace(/^\/+/, '').replace(/\\/g, '/');
	if (!cleaned || cleaned.includes('?') || cleaned.includes('#')) return null;
	if (isReservedKey(cleaned)) return null;
	const segments = cleaned.split('/');
	if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
	if (UTF8.encode(cleaned).byteLength > MAX_OBJECT_KEY_BYTES) return null;
	return cleaned;
}

/**
 * @typedef {'INVALID_KEY'|'EXISTS'|'NOT_FOUND'|'INVALID_CACHE_CONTROL'|'FORBIDDEN'|'BAD_UPLOAD'} ObjectErrorCode
 */

/**
 * @param {ObjectErrorCode} code
 * @returns {string}
 */
export function objectErrorMessage(code) {
	switch (code) {
		case 'INVALID_KEY':
			return 'Invalid or missing key';
		case 'EXISTS':
			return 'Object exists';
		case 'NOT_FOUND':
			return 'Not found';
		case 'INVALID_CACHE_CONTROL':
			return 'Invalid Cache-Control';
		case 'FORBIDDEN':
			return 'Key is outside this token scope';
		case 'BAD_UPLOAD':
			return 'Unknown upload, or a part that is missing, too small or out of range';
		default:
			return 'Object error';
	}
}

/**
 * @param {ObjectErrorCode} code
 * @returns {number}
 */
export function objectErrorStatus(code) {
	switch (code) {
		case 'INVALID_KEY':
			return 400;
		case 'INVALID_CACHE_CONTROL':
		case 'BAD_UPLOAD':
			return 400;
		case 'FORBIDDEN':
			return 403;
		case 'EXISTS':
			return 409;
		case 'NOT_FOUND':
			return 404;
		default:
			return 500;
	}
}

/**
 * Empty/omitted defaults to live revalidation. Anything else must be one of the two known policies.
 * @param {string|null|undefined} value
 * @returns {{ ok: true, cacheControl: string } | { ok: false, code: 'INVALID_CACHE_CONTROL' }}
 */
export function resolveCacheControl(value) {
	if (value == null) return { ok: true, cacheControl: MUTABLE_CACHE_CONTROL };
	const trimmed = String(value).trim();
	if (!trimmed) return { ok: true, cacheControl: MUTABLE_CACHE_CONTROL };
	if (trimmed === MUTABLE_CACHE_CONTROL || trimmed === IMMUTABLE_CACHE_CONTROL) {
		return { ok: true, cacheControl: trimmed };
	}
	return { ok: false, code: 'INVALID_CACHE_CONTROL' };
}

/**
 * Public origin for object URLs. HTTP handlers pass the request origin; RPC uses env.
 * @param {Object} env
 * @param {string} [requestOrigin]
 * @returns {string}
 */
export function publicOrigin(env, requestOrigin) {
	if (requestOrigin) return requestOrigin.replace(/\/$/, '');
	if (env?.PUBLIC_ORIGIN) return String(env.PUBLIC_ORIGIN).replace(/\/$/, '');
	return DEFAULT_CDN_ORIGIN;
}

/**
 * Dedicated origin for `/admin` when configured in non-development environments.
 * Returns `null` when `/admin` shares the request origin (local `wrangler dev` or unset).
 * @param {Object} env
 * @returns {string|null}
 */
export function adminOrigin(env) {
	if (env?.ENVIRONMENT === 'development') return null;
	const raw = String(env?.ADMIN_ORIGIN || '').trim();
	if (!raw) return null;
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
		return parsed.origin;
	} catch {
		return null;
	}
}

/**
 * @param {string} key
 * @param {string} [explicit]
 * @returns {string}
 */
function contentTypeForKey(key, explicit) {
	if (explicit) return explicit;
	const extension = fileExtension(key);
	return CONTENT_TYPES[extension] || 'application/octet-stream';
}

/**
 * @param {ArrayBuffer|Uint8Array|undefined} bytes
 * @returns {string|null}
 */
function bytesToHex(bytes) {
	if (!bytes) return null;
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	return [...view].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Compute SHA-256 digest for in-memory bodies so R2 stores a native integrity
 * checksum without buffering `ReadableStream` uploads.
 * @param {unknown} body
 * @returns {Promise<ArrayBuffer|null>}
 */
async function bodySha256(body) {
	if (typeof body === 'string') {
		return crypto.subtle.digest('SHA-256', UTF8.encode(body));
	}
	if (body instanceof ArrayBuffer) {
		return crypto.subtle.digest('SHA-256', body);
	}
	if (ArrayBuffer.isView(body)) {
		return crypto.subtle.digest('SHA-256', body);
	}
	return null;
}

/**
 * Whether this caller may write this key now, and how. Shared by a plain PUT and an upload in parts.
 * @param {Object} env
 * @param {import('./scopes.js').Scope} scope
 * @param {{ key: string, contentType?: string, cacheControl?: string, overwrite?: boolean }} input
 * @returns {Promise<{ ok: true, key: string, httpMetadata: { contentType: string, cacheControl: string }, createOnly: boolean, existing: R2Object|null } | { ok: false, code: ObjectErrorCode, key?: string }>}
 */
async function planWrite(env, scope, input) {
	const key = normalizeObjectKey(input.key);
	if (!key) return { ok: false, code: 'INVALID_KEY' };
	if (!scopeAllows(scope, 'put', key)) return { ok: false, code: 'FORBIDDEN', key };

	const cache = resolveCacheControl(input.cacheControl);
	if (!cache.ok) return { ok: false, code: 'INVALID_CACHE_CONTROL', key };

	const cacheControl = cache.cacheControl;
	const createOnly = cacheControl === IMMUTABLE_CACHE_CONTROL || input.overwrite === false;

	const existing = typeof env.CDN_BUCKET.head === 'function' ? await env.CDN_BUCKET.head(key) : null;
	if (existing) {
		// Never overwrite an existing immutable snapshot, even on a default mutable PUT.
		if (createOnly || isImmutableCacheControl(existing.httpMetadata?.cacheControl)) {
			return { ok: false, code: 'EXISTS', key };
		}
	}
	return { ok: true, key, httpMetadata: { contentType: contentTypeForKey(key, input.contentType), cacheControl }, createOnly, existing };
}

/**
 * Purge and activity log after a write.
 * @param {Object} env
 * @param {import('./scopes.js').Scope} scope
 * @param {string} key
 * @param {string} cacheControl
 * @param {boolean} createOnly
 * @param {{ id: string|null }|null} previous
 * @param {number|undefined} size
 */
async function afterWrite(env, scope, key, cacheControl, createOnly, previous, size) {
	// Immutable keys are create-only, so nothing cached under them can go stale.
	// Live keys can be republished, so the edge copy has to go.
	const purge = createOnly ? { purged: false, reason: 'immutable' } : await purgeObjectKey(key);
	console.log('object stored', { app: scope.app, key, cacheControl, purged: purge.purged, purgeReason: purge.reason });
	await recordActivity(env, { actor: scope.app, action: previous ? 'replace' : 'upload', key, size, version: previous?.id });
	return purge.purged;
}

/**
 * @param {Object} env
 * @param {import('./scopes.js').Scope} scope
 * @param {{ key: string, body: BodyInit, contentType?: string, cacheControl?: string, overwrite?: boolean, origin?: string }} input
 * @returns {Promise<{ ok: true, key: string, url: string, cacheControl: string, purged: boolean, sha256?: string|null } | { ok: false, code: ObjectErrorCode, key?: string }>}
 */
export async function storeObject(env, scope, input) {
	const plan = await planWrite(env, scope, input);
	if (!plan.ok) return plan;
	const { key, httpMetadata, createOnly, existing } = plan;
	const { cacheControl } = httpMetadata;

	// A live key that is about to be replaced keeps its outgoing copy.
	const previous = !createOnly && existing ? await snapshotVersion(env, key, scope.app, 'replaced', { existing }) : null;

	const digest = await bodySha256(input.body);
	/** @type {R2PutOptions} */
	const putOptions = { httpMetadata };
	if (digest) {
		putOptions.sha256 = digest;
	}
	if (createOnly) {
		putOptions.onlyIf = new Headers({ 'If-None-Match': '*' });
	}

	const written = await env.CDN_BUCKET.put(key, input.body, putOptions);
	if (createOnly && written === null) {
		return { ok: false, code: 'EXISTS', key };
	}

	const purged = await afterWrite(env, scope, key, cacheControl, createOnly, previous, written?.size);
	const sha256 = bytesToHex(written?.checksums?.sha256) || bytesToHex(digest || undefined);

	return {
		ok: true,
		key,
		url: `${publicOrigin(env, input.origin)}/${key}`,
		cacheControl,
		purged,
		...(sha256 ? { sha256 } : {}),
	};
}

/**
 * Files over Cloudflare's 100 MB request limit arrive in parts, and R2 joins them.
 * R2 wants every part but the last to be equally big, and at least 5 MiB.
 */
export const UPLOAD_PART_BYTES = 90 * 1024 * 1024;
const MAX_UPLOAD_PARTS = 10_000;

/**
 * @param {Object} env
 * @param {import('./scopes.js').Scope} scope
 * @param {{ key: string, contentType?: string, cacheControl?: string, overwrite?: boolean }} input
 * @returns {Promise<{ ok: true, key: string, uploadId: string, partBytes: number } | { ok: false, code: ObjectErrorCode, key?: string }>}
 */
export async function startUpload(env, scope, input) {
	const plan = await planWrite(env, scope, input);
	if (!plan.ok) return plan;
	const upload = await env.CDN_BUCKET.createMultipartUpload(plan.key, { httpMetadata: plan.httpMetadata });
	return { ok: true, key: plan.key, uploadId: upload.uploadId, partBytes: UPLOAD_PART_BYTES };
}

/**
 * An upload that was started, for a caller that may write its key. R2 only finds it under the key it was started with.
 * @param {Object} env
 * @param {import('./scopes.js').Scope} scope
 * @param {string} rawKey
 * @param {string} uploadId
 * @returns {{ ok: true, key: string, upload: R2MultipartUpload } | { ok: false, code: ObjectErrorCode, key?: string }}
 */
function openUpload(env, scope, rawKey, uploadId) {
	const key = normalizeObjectKey(rawKey);
	if (!key) return { ok: false, code: 'INVALID_KEY' };
	if (!scopeAllows(scope, 'put', key)) return { ok: false, code: 'FORBIDDEN', key };
	if (!uploadId) return { ok: false, code: 'BAD_UPLOAD', key };
	return { ok: true, key, upload: env.CDN_BUCKET.resumeMultipartUpload(key, uploadId) };
}

/**
 * @param {Object} env
 * @param {import('./scopes.js').Scope} scope
 * @param {{ key: string, uploadId: string, part: number, body: ReadableStream|ArrayBuffer }} input
 * @returns {Promise<{ ok: true, partNumber: number, etag: string } | { ok: false, code: ObjectErrorCode, key?: string }>}
 */
export async function storePart(env, scope, input) {
	const open = openUpload(env, scope, input.key, input.uploadId);
	if (!open.ok) return open;
	if (!Number.isInteger(input.part) || input.part < 1 || input.part > MAX_UPLOAD_PARTS) return { ok: false, code: 'BAD_UPLOAD', key: open.key };
	try {
		return { ok: true, ...(await open.upload.uploadPart(input.part, input.body)) };
	} catch (error) {
		return badUpload(error, open.key);
	}
}

/**
 * Joins the parts. The key is checked again: something may have been written there since the start.
 * @param {Object} env
 * @param {import('./scopes.js').Scope} scope
 * @param {{ key: string, uploadId: string, parts: R2UploadedPart[], contentType?: string, cacheControl?: string, overwrite?: boolean, origin?: string }} input
 * @returns {Promise<{ ok: true, key: string, url: string, cacheControl: string, size: number, purged: boolean } | { ok: false, code: ObjectErrorCode, key?: string }>}
 */
export async function finishUpload(env, scope, input) {
	const open = openUpload(env, scope, input.key, input.uploadId);
	if (!open.ok) return open;
	if (!Array.isArray(input.parts) || !input.parts.length) return { ok: false, code: 'BAD_UPLOAD', key: open.key };
	const plan = await planWrite(env, scope, input);
	if (!plan.ok) return plan;

	const { key, createOnly, existing } = plan;
	const previous = existing ? await snapshotVersion(env, key, scope.app, 'replaced', { existing }) : null;
	let written;
	try {
		written = await open.upload.complete(input.parts);
	} catch (error) {
		return badUpload(error, key);
	}
	const cacheControl = written.httpMetadata?.cacheControl || plan.httpMetadata.cacheControl;
	const purged = await afterWrite(env, scope, key, cacheControl, createOnly, previous, written.size);
	return { ok: true, key, url: `${publicOrigin(env, input.origin)}/${key}`, cacheControl, size: written.size, purged };
}

/**
 * Drops the parts sent so far. R2 does the same by itself for an upload nobody finishes within a week.
 * @param {Object} env
 * @param {import('./scopes.js').Scope} scope
 * @param {string} key
 * @param {string} uploadId
 * @returns {Promise<{ ok: true, key: string } | { ok: false, code: ObjectErrorCode, key?: string }>}
 */
export async function cancelUpload(env, scope, key, uploadId) {
	const open = openUpload(env, scope, key, uploadId);
	if (!open.ok) return open;
	try {
		await open.upload.abort();
	} catch (error) {
		return badUpload(error, open.key);
	}
	return { ok: true, key: open.key };
}

/**
 * R2 reports the caller's mistakes as errors with a code in the text. The rest is trouble of our own.
 * @param {unknown} error
 * @param {string} key
 * @returns {{ ok: false, code: 'BAD_UPLOAD', key: string }}
 */
function badUpload(error, key) {
	const message = error instanceof Error ? error.message : String(error);
	if (!/\((10011|10024|10025|10048)\)/.test(message)) throw error;
	return { ok: false, code: 'BAD_UPLOAD', key };
}

/**
 * Metadata only (`head`). Does not download the object body.
 * @param {Object} env
 * @param {import('./scopes.js').Scope} scope
 * @param {string} key
 * @param {string} [origin]
 * @returns {Promise<{ ok: true, key: string, size: number, etag: string, uploaded: Date, contentType: string|null, cacheControl: string|null, sha256: string|null, url: string } | { ok: false, code: ObjectErrorCode, key?: string }>}
 */
export async function loadObjectMeta(env, scope, key, origin) {
	const normalized = normalizeObjectKey(key);
	if (!normalized) return { ok: false, code: 'INVALID_KEY' };
	if (!scopeAllows(scope, 'get', normalized)) return { ok: false, code: 'FORBIDDEN', key: normalized };

	const object = await env.CDN_BUCKET.head(normalized);
	if (!object) return { ok: false, code: 'NOT_FOUND', key: normalized };

	return {
		ok: true,
		key: normalized,
		size: object.size,
		etag: object.httpEtag,
		uploaded: object.uploaded,
		contentType: object.httpMetadata?.contentType || null,
		cacheControl: object.httpMetadata?.cacheControl || null,
		sha256: bytesToHex(object.checksums?.sha256),
		url: `${publicOrigin(env, origin)}/${normalized}`,
	};
}

/**
 * @param {Object} env
 * @param {import('./scopes.js').Scope} scope
 * @param {string} key
 * @returns {Promise<{ ok: true, key: string, object: R2ObjectBody } | { ok: false, code: ObjectErrorCode, key?: string }>}
 */
export async function loadObjectBody(env, scope, key) {
	const normalized = normalizeObjectKey(key);
	if (!normalized) return { ok: false, code: 'INVALID_KEY' };
	if (!scopeAllows(scope, 'get', normalized)) return { ok: false, code: 'FORBIDDEN', key: normalized };

	const object = await env.CDN_BUCKET.get(normalized);
	if (!object) return { ok: false, code: 'NOT_FOUND', key: normalized };

	return { ok: true, key: normalized, object };
}

/**
 * @param {Object} env
 * @param {import('./scopes.js').Scope} scope
 * @param {string} key
 * @param {{ keepVersion?: boolean, log?: boolean }} [options] Both default to true; a move turns them off.
 * @returns {Promise<{ ok: true, key: string, purged: boolean } | { ok: false, code: ObjectErrorCode, key?: string }>}
 */
export async function removeObject(env, scope, key, options = {}) {
	const normalized = normalizeObjectKey(key);
	if (!normalized) return { ok: false, code: 'INVALID_KEY' };
	if (!scopeAllows(scope, 'delete', normalized)) return { ok: false, code: 'FORBIDDEN', key: normalized };

	const existing = await env.CDN_BUCKET.head(normalized);
	if (!existing) return { ok: false, code: 'NOT_FOUND', key: normalized };

	// The last copy stays restorable until the nightly clean-up expires it.
	const kept = options.keepVersion === false ? null : await snapshotVersion(env, normalized, scope.app, 'deleted', { existing });

	await env.CDN_BUCKET.delete(normalized);
	try {
		// The key's request counters go with it.
		await env.CDN_BUCKET.delete(analyticsKeysFor(normalized));
	} catch {
		// Counters are bookkeeping; never fail a delete over them.
	}
	const purge = await purgeObjectKey(normalized);

	console.log('object deleted', { app: scope.app, key: normalized, purged: purge.purged, purgeReason: purge.reason });
	if (options.log !== false) {
		await recordActivity(env, { actor: scope.app, action: 'delete', key: normalized, size: existing.size, version: kept?.id });
	}

	return { ok: true, key: normalized, purged: purge.purged };
}

/**
 * Rename or move: copy to the new key with the same metadata, then remove the
 * old one. The old URL stops working, so this needs `delete` on the source as
 * well as `put` on the destination, and it never overwrites.
 * @param {Object} env
 * @param {import('./scopes.js').Scope} scope
 * @param {string} from
 * @param {string} to
 * @param {string} [origin]
 * @returns {Promise<{ ok: true, from: string, key: string, url: string, purged: boolean } | { ok: false, code: ObjectErrorCode, key?: string }>}
 */
export async function moveObject(env, scope, from, to, origin) {
	const source = normalizeObjectKey(from);
	const target = normalizeObjectKey(to);
	if (!source || !target || source === target) return { ok: false, code: 'INVALID_KEY' };
	if (!scopeAllows(scope, 'get', source) || !scopeAllows(scope, 'delete', source)) return { ok: false, code: 'FORBIDDEN', key: source };
	if (!scopeAllows(scope, 'put', target)) return { ok: false, code: 'FORBIDDEN', key: target };

	// Check destination first so we never open & cancel a source body stream on conflict.
	if (await env.CDN_BUCKET.head(target)) {
		return { ok: false, code: 'EXISTS', key: target };
	}

	const object = await env.CDN_BUCKET.get(source);
	if (!object) return { ok: false, code: 'NOT_FOUND', key: source };

	let written;
	try {
		written = await env.CDN_BUCKET.put(target, object.body, {
			httpMetadata: object.httpMetadata,
			customMetadata: object.customMetadata,
			onlyIf: new Headers({ 'If-None-Match': '*' }),
		});
	} catch (error) {
		try {
			await object.body?.cancel?.();
		} catch {
			// already consumed or cancelled
		}
		throw error;
	}
	if (written === null) {
		try {
			await object.body?.cancel?.();
		} catch {
			// already consumed or cancelled
		}
		return { ok: false, code: 'EXISTS', key: target };
	}

	const removed = await removeObject(env, scope, source, { keepVersion: false, log: false });
	if (!removed.ok) return removed;
	await moveVersions(env, source, target);

	console.log('object moved', { app: scope.app, from: source, to: target });
	await recordActivity(env, { actor: scope.app, action: 'move', key: source, to: target, size: written?.size });
	return { ok: true, from: source, key: target, url: `${publicOrigin(env, origin)}/${target}`, purged: removed.purged };
}

/**
 * Put a kept version back at its key. Whatever is there now is kept as a
 * version first, so a restore can itself be undone. A file marked as never
 * changing is not overwritten.
 * @param {Object} env
 * @param {import('./scopes.js').Scope} scope
 * @param {string} key
 * @param {string} versionId
 * @param {string} [origin]
 * @returns {Promise<{ ok: true, key: string, url: string, purged: boolean } | { ok: false, code: ObjectErrorCode, key?: string }>}
 */
export async function restoreVersion(env, scope, key, versionId, origin) {
	const normalized = normalizeObjectKey(key);
	if (!normalized) return { ok: false, code: 'INVALID_KEY' };
	if (!scopeAllows(scope, 'put', normalized)) return { ok: false, code: 'FORBIDDEN', key: normalized };
	if (!VERSION_ID.test(String(versionId || ''))) return { ok: false, code: 'NOT_FOUND', key: normalized };

	const current = await env.CDN_BUCKET.head(normalized);
	if (isImmutableCacheControl(current?.httpMetadata?.cacheControl)) return { ok: false, code: 'EXISTS', key: normalized };

	const vKey = versionKey(normalized, versionId);
	if (!(await env.CDN_BUCKET.head(vKey))) return { ok: false, code: 'NOT_FOUND', key: normalized };

	// Snapshot current BEFORE opening version.body so two R2 streams aren't held open at once.
	// Pruning waits until the restore is written, so it cannot remove the copy being read.
	const previous = current ? await snapshotVersion(env, normalized, scope.app, 'replaced', { prune: false, existing: current }) : null;

	const version = await env.CDN_BUCKET.get(vKey);
	if (!version) return { ok: false, code: 'NOT_FOUND', key: normalized };

	let written;
	try {
		written = await env.CDN_BUCKET.put(normalized, version.body, { httpMetadata: version.httpMetadata });
	} catch (error) {
		try {
			await version.body?.cancel?.();
		} catch {
			// already consumed or cancelled
		}
		throw error;
	}
	await pruneVersions(env, normalized);
	const purge = await purgeObjectKey(normalized);

	console.log('object restored', { app: scope.app, key: normalized, version: versionId, purged: purge.purged });
	await recordActivity(env, { actor: scope.app, action: 'restore', key: normalized, size: written?.size, version: previous?.id });

	return { ok: true, key: normalized, url: `${publicOrigin(env, origin)}/${normalized}`, purged: purge.purged };
}

/** R2 returns at most this many keys per `list` call. */
export const MAX_LIST_LIMIT = 1000;

/**
 * Resolve which prefix a list request covers. An omitted prefix means "the whole
 * bucket" for an operator and "my prefix" for a token with exactly one, which is
 * the common case; a multi-prefix token has to say which one it means.
 * @param {import('./scopes.js').Scope} scope
 * @param {string} requested
 * @returns {string|null} null when the scope cannot imply a prefix.
 */
function resolveListPrefix(scope, requested) {
	if (requested) return requested.replace(/^\/+/, '').replace(/\\/g, '/');
	const prefixes = Array.isArray(scope?.prefixes) ? scope.prefixes : [];
	if (prefixes.includes(ALL_PREFIXES)) return '';
	if (prefixes.length === 1) return prefixes[0];
	return null;
}

/**
 * Paginated, prefix-scoped listing. Returns one R2 page plus its cursor rather
 * than silently stopping at the first 1000 keys.
 *
 * Enforces `scopeAllows` on every returned object and folder prefix so tokens
 * whose prefix has no trailing slash (e.g. `"heard"` or an exact single-object
 * key) can never receive sibling keys (`"heard-staging/..."`).
 *
 * @param {Object} env
 * @param {import('./scopes.js').Scope} scope
 * @param {{ prefix?: string, cursor?: string, limit?: number|string|null, delimiter?: string }} [options]
 * @returns {Promise<{ ok: true, prefix: string, objects: Array<{ key: string, size: number, uploaded: string, etag: string, contentType: string|null, cacheControl: string|null }>, prefixes: string[], truncated: boolean, cursor: string|null } | { ok: false, code: ObjectErrorCode, key?: string }>}
 */
export async function listObjects(env, scope, options = {}) {
	const rawRequested = String(options.prefix || '');
	if (CONTROL_CHARS.test(rawRequested) || rawRequested.includes('?') || rawRequested.includes('#')) {
		return { ok: false, code: 'INVALID_KEY' };
	}

	const prefix = resolveListPrefix(scope, rawRequested);
	if (prefix === null) return { ok: false, code: 'FORBIDDEN' };
	if (prefix) {
		const segments = prefix.replace(/\/+$/, '').split('/');
		if (segments.some((segment) => segment === '.' || segment === '..')) {
			return { ok: false, code: 'INVALID_KEY', key: prefix };
		}
		if (isReservedKey(prefix)) {
			return { ok: false, code: 'INVALID_KEY', key: prefix };
		}
	}
	if (!scopeAllows(scope, 'list', prefix || ALL_PREFIXES)) return { ok: false, code: 'FORBIDDEN', key: prefix };

	const requestedLimit = Number(options.limit);
	const limit =
		Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.min(Math.floor(requestedLimit), MAX_LIST_LIMIT) : MAX_LIST_LIMIT;

	let cursor = options.cursor || undefined;
	let startAfter;
	let page;
	let objects = [];
	let prefixes = [];

	// When an operator lists the whole bucket (`prefix === ''`), skip over
	// reserved subtrees (`_cdn/`, `analytics/`) so callers don't receive empty pages.
	for (let attempt = 0; attempt < 5; attempt++) {
		/** @type {R2ListOptions} */
		const listOptions = {
			prefix: prefix || undefined,
			delimiter: options.delimiter || undefined,
			limit,
			include: ['httpMetadata'],
		};
		if (cursor) listOptions.cursor = cursor;
		if (startAfter) listOptions.startAfter = startAfter;

		page = await env.CDN_BUCKET.list(listOptions);
		objects = page.objects
			.filter((object) => !isReservedKey(object.key) && scopeAllows(scope, 'list', object.key))
			.map((object) => ({
				key: object.key,
				size: object.size,
				uploaded: object.uploaded instanceof Date ? object.uploaded.toISOString() : object.uploaded,
				etag: object.httpEtag,
				contentType: object.httpMetadata?.contentType || null,
				cacheControl: object.httpMetadata?.cacheControl || null,
			}));
		prefixes = (page.delimitedPrefixes || []).filter(
			(delimited) => !isReservedKey(delimited) && scopeAllows(scope, 'list', delimited),
		);

		if (objects.length || prefixes.length || !page.truncated) break;

		const lastKey = page.objects[page.objects.length - 1]?.key || '';
		const skipTo = !prefix && lastKey ? reservedSkipCursor(lastKey) : null;
		if (skipTo) {
			cursor = undefined;
			startAfter = skipTo;
		} else {
			cursor = page.cursor;
			startAfter = undefined;
		}
	}

	return {
		ok: true,
		prefix,
		objects,
		prefixes,
		truncated: Boolean(page?.truncated),
		cursor: page?.truncated ? page.cursor : null,
	};
}
