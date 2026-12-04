/**
 * Media streaming handlers for DXD CDN
 * Handles RFC 9110 byte-range requests for video and audio streaming.
 */

import { CONTENT_TYPES, fileExtension } from '../config/constants.js';
import { recordServe } from '../services/analytics.js';
import { applyPublicCacheHeaders, liveEdgeMaxAge, preconditionResponse } from '../utils/cache.js';

const OPEN_RANGE_CHUNK_BYTES = 1024 * 1024; // 1 MiB

/**
 * RFC 5987-safe `Content-Disposition: attachment` header value.
 * @param {string} filename
 * @returns {string}
 */
export function attachmentDisposition(filename) {
	const base = String(filename || 'download').split('/').pop() || 'download';
	const ascii = base.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
	const utf8 = encodeURIComponent(base).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
	return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/**
 * Parse a single RFC 9110 byte range (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`).
 * Returns `{ ok: true, start, end }`, `{ ok: false, status: 400 }` (malformed),
 * or `{ ok: false, status: 416 }` (unsatisfiable).
 * @param {string} rangeHeader
 * @param {number} size
 * @returns {{ ok: true, start: number, end: number } | { ok: false, status: 400|416 }}
 */
export function parseByteRange(rangeHeader, size) {
	const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader || '').trim());
	if (!match) return { ok: false, status: 400 };
	const [, rawStart, rawEnd] = match;
	if (!rawStart && !rawEnd) return { ok: false, status: 400 };
	if (size <= 0) return { ok: false, status: 416 };

	// Suffix range: bytes=-N → last N bytes of the representation.
	if (!rawStart && rawEnd) {
		const suffix = Number.parseInt(rawEnd, 10);
		if (!Number.isFinite(suffix) || suffix <= 0) return { ok: false, status: 416 };
		const start = Math.max(size - suffix, 0);
		return { ok: true, start, end: size - 1 };
	}

	const start = Number.parseInt(rawStart, 10);
	if (!Number.isFinite(start) || start < 0 || start >= size) return { ok: false, status: 416 };

	// Open-ended range: bytes=start- → cap to 1 MiB chunks for efficient streaming.
	if (!rawEnd) {
		const end = Math.min(start + OPEN_RANGE_CHUNK_BYTES - 1, size - 1);
		return { ok: true, start, end };
	}

	// Explicit end: RFC 9110 §14.1.2 clamps end >= size to size - 1.
	const requestedEnd = Number.parseInt(rawEnd, 10);
	if (!Number.isFinite(requestedEnd) || requestedEnd < start) return { ok: false, status: 416 };
	const end = Math.min(requestedEnd, size - 1);
	return { ok: true, start, end };
}

/**
 * @param {R2Object|R2ObjectBody} object
 * @param {Object} env
 * @param {string} path
 * @returns {Promise<R2ObjectBody|null>}
 */
async function fullMediaObject(object, env, path) {
	if ('body' in object && object.body) return object;
	const full = await env.CDN_BUCKET.get(path);
	return full && 'body' in full ? full : null;
}

/**
 * Resolve Content-Type for a streamed media object, honoring explicit stored types.
 * @param {R2Object} object
 * @param {string} path
 * @returns {string}
 */
function mediaContentType(object, path) {
	const stored = object.httpMetadata?.contentType;
	if (stored && stored !== 'application/octet-stream') return stored;
	return CONTENT_TYPES[fileExtension(path)] || stored || 'application/octet-stream';
}

/**
 * Handle Range-capable media streaming (MP4, WebM, MOV, MP3, M4A, OGG, WAV).
 * @param {Request} request - Incoming request
 * @param {R2Object} object - R2 object metadata
 * @param {Object} env - Environment bindings
 * @param {ExecutionContext} ctx - Execution context
 * @param {string} path - Normalized R2 object key
 * @param {{ forceDownload?: boolean }} [options]
 * @returns {Promise<Response>}
 */
export async function handleMediaStream(request, object, env, ctx, path, options = {}) {
	const headers = new Headers({
		'Content-Type': mediaContentType(object, path),
		'Accept-Ranges': 'bytes',
		'X-Content-Type-Options': 'nosniff',
		'Access-Control-Allow-Origin': '*',
		'Access-Control-Expose-Headers': 'ETag, Content-Length, Content-Type, Accept-Ranges, Content-Range',
	});
	applyPublicCacheHeaders(headers, object, path, liveEdgeMaxAge(env));

	if (options.forceDownload) {
		headers.set('Content-Disposition', attachmentDisposition(path));
	}

	const precond = preconditionResponse(request, object, headers);
	if (precond) return precond;

	const isHead = request.method === 'HEAD';
	const shouldCount = !isHead && request.headers.get('Sec-Fetch-Site') !== 'same-origin';

	if (isHead) {
		headers.set('Content-Length', String(object.size));
		return new Response(null, { status: 200, headers });
	}

	if (request.headers.has('range')) {
		try {
			const range = request.headers.get('range') || '';
			const size = object.size;
			const parsed = parseByteRange(range, size);

			if (!parsed.ok) {
				return new Response(parsed.status === 400 ? 'Invalid Range Header' : 'Requested Range Not Satisfiable', {
					status: parsed.status,
					headers: {
						'Accept-Ranges': 'bytes',
						'Content-Range': `bytes */${size}`,
						'Cache-Control': 'no-store',
					},
				});
			}

			const { start, end } = parsed;
			const length = end - start + 1;
			const ranged = await env.CDN_BUCKET.get(path, { range: { offset: start, length } });

			if (!ranged || !ranged.body) {
				return new Response('Requested Range Not Satisfiable', {
					status: 416,
					headers: {
						'Accept-Ranges': 'bytes',
						'Content-Range': `bytes */${size}`,
						'Cache-Control': 'no-store',
					},
				});
			}

			headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
			headers.set('Content-Length', String(length));

			// Count initial playback requests (start === 0) rather than every mid-stream chunk.
			if (shouldCount && start === 0) {
				recordServe(env, ctx, { key: path, status: 206, bytes: length, method: request.method, ranged: true, source: 'r2' });
			}

			return new Response(ranged.body, {
				status: 206,
				headers,
			});
		} catch (error) {
			console.error('Range request error:', error);
			const full = await fullMediaObject(object, env, path);
			if (!full) {
				return new Response('File not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
			}
			headers.set('Content-Length', String(object.size));

			if (shouldCount) {
				recordServe(env, ctx, { key: path, status: 200, bytes: object.size, method: request.method, ranged: false, source: 'r2' });
			}

			return new Response(full.body, { headers });
		}
	}

	const full = await fullMediaObject(object, env, path);
	if (!full) {
		return new Response('File not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
	}

	headers.set('Content-Length', String(object.size));

	if (shouldCount) {
		recordServe(env, ctx, { key: path, status: 200, bytes: object.size, method: request.method, ranged: false, source: 'r2' });
	}

	return new Response(full.body, { headers });
}

/** Backwards-compatible alias for `handleMediaStream`. */
export const handleMp4Stream = handleMediaStream;
