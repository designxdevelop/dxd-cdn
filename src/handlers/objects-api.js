/**
 * Programmatic object put/get for any DXD app or client project.
 *
 * Auth: `Authorization: Bearer <token>`, header only. The token is either an `APP_TOKENS` entry, which is limited
 * to its own prefixes and ops, or `UPLOAD_PASSWORD`, which is the operator
 * token and can reach the whole bucket. Prefix and op checks live in
 * src/services/objects.js; this module only maps the result to a status code.
 *
 * Keys are project-agnostic. Convention (recommended):
 *   {client}/{project}/{env}/...
 * Examples:
 *   acme/site/prod/hero.webp
 *   dxd-studio/countdown/prod/widgets/{id}/config.json
 */

import {
	cancelUpload,
	finishUpload,
	listObjects,
	loadObjectBody,
	loadObjectMeta,
	objectErrorMessage,
	objectErrorStatus,
	removeObject,
	startUpload,
	storeObject,
	storePart,
} from '../services/objects.js';
import { resolveScope } from '../services/scopes.js';
import { getCorsHeaders } from '../utils/cors.js';

/** Maximum chunked body buffered when no Content-Length header is provided. */
const MAX_CHUNKED_BUFFER_BYTES = 25 * 1024 * 1024;

function jsonHeaders() {
	return {
		'Content-Type': 'application/json',
		'Cache-Control': 'no-store',
		...getCorsHeaders(),
	};
}

function unauthorized() {
	return new Response(JSON.stringify({ error: 'Unauthorized' }), {
		status: 401,
		headers: jsonHeaders(),
	});
}

function badRequest(message) {
	return new Response(JSON.stringify({ error: message }), {
		status: 400,
		headers: jsonHeaders(),
	});
}

function objectFailResponse(result) {
	return new Response(JSON.stringify({ error: objectErrorMessage(result.code), code: result.code, key: result.key }), {
		status: objectErrorStatus(result.code),
		headers: jsonHeaders(),
	});
}

/**
 * Read a chunked request body up to `maxBytes` when `Content-Length` is missing.
 * R2 requires a known length for `ReadableStream`, so small chunked payloads are
 * buffered with an explicit cap while sized uploads stream directly to R2.
 * @param {Request} request
 * @param {number} maxBytes
 * @returns {Promise<{ ok: true, body: Uint8Array } | { ok: false }>}
 */
async function readBoundedBody(request, maxBytes) {
	if (!request.body) return { ok: true, body: new Uint8Array(0) };
	const reader = request.body.getReader();
	/** @type {Uint8Array[]} */
	const chunks = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				return { ok: false };
			}
			chunks.push(value);
		}
	} catch (error) {
		await reader.cancel().catch(() => {});
		throw error;
	}
	const combined = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { ok: true, body: combined };
}

/**
 * PUT /api/objects
 * Headers:
 *   Authorization: Bearer <app token or UPLOAD_PASSWORD>
 *   Content-Type: application/json | application/javascript | ...
 *   X-DXD-Object-Key: path/inside/bucket.json  (required)
 *   X-DXD-Cache-Control: optional Cache-Control for public GETs
 *   X-DXD-Overwrite: "true" (default) | "false"
 * Body: raw object bytes (streamed directly to R2 when Content-Length is present)
 *
 * JSON alternate (X-DXD-Json-Envelope: true):
 *   { "key": "...", "body": "<string or base64>", "encoding": "utf8"|"base64", "cacheControl": "...", "contentType": "..." }
 */
export async function handlePutObjectApi(request, env, url) {
	const scope = await resolveScope(request, url, env);
	if (!scope) return unauthorized();

	const envelope = request.headers.get('X-DXD-Json-Envelope') === 'true';
	let key;
	/** @type {BodyInit} */
	let body;
	let contentType;
	let cacheControl;
	let overwrite = true;

	if (envelope) {
		let payload;
		try {
			payload = await request.json();
		} catch {
			return badRequest('Invalid JSON envelope');
		}
		if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
			return badRequest('Invalid JSON envelope');
		}
		key = payload.key;
		contentType = payload.contentType;
		cacheControl = payload.cacheControl;
		overwrite = payload.overwrite !== false;
		try {
			if (payload.encoding === 'base64') {
				body = Uint8Array.from(atob(String(payload.body || '')), (c) => c.charCodeAt(0));
			} else {
				body = String(payload.body ?? '');
			}
		} catch {
			return badRequest('Invalid JSON envelope');
		}
	} else {
		key = request.headers.get('X-DXD-Object-Key') || url.searchParams.get('key') || '';
		contentType = request.headers.get('Content-Type') || undefined;
		cacheControl = request.headers.get('X-DXD-Cache-Control') || undefined;
		overwrite = request.headers.get('X-DXD-Overwrite') !== 'false';

		const contentLengthHeader = request.headers.get('Content-Length');
		const contentLength = contentLengthHeader !== null ? Number(contentLengthHeader) : NaN;
		if (request.body && Number.isFinite(contentLength) && contentLength >= 0 && contentLength > 4 * 1024 * 1024) {
			// Stream large known-length payloads straight to R2 without buffering in Worker RAM.
			body = request.body;
		} else if (request.body && Number.isFinite(contentLength) && contentLength >= 0) {
			// Small payloads (<= 4 MiB) buffer cheaply so R2 receives a native SHA-256 checksum.
			body = await request.arrayBuffer();
		} else {
			const bounded = await readBoundedBody(request, MAX_CHUNKED_BUFFER_BYTES);
			if (!bounded.ok) {
				return new Response(
					JSON.stringify({ error: 'Payload too large without Content-Length header' }),
					{ status: 413, headers: jsonHeaders() },
				);
			}
			body = bounded.body;
		}
	}

	const result = await storeObject(env, scope, {
		key,
		body,
		contentType,
		cacheControl,
		overwrite,
		origin: url.origin,
	});

	if (!result.ok) {
		if (body instanceof ReadableStream) {
			await body.cancel().catch(() => {});
		}
		return objectFailResponse(result);
	}

	return new Response(JSON.stringify(result), {
		status: 201,
		headers: jsonHeaders(),
	});
}

/**
 * A file over 100 MB, in parts. The admin panel uses it as well.
 *   POST   ?key=                      starts, returns `uploadId` and `partBytes`
 *   PUT    ?key=&uploadId=&part=1     one part: raw bytes, returns `partNumber` and `etag`
 *   POST   ?key=&uploadId=            finishes, body `{ "parts": [{ partNumber, etag }] }`
 *   DELETE ?key=&uploadId=            gives up
 * @param {Request} request
 * @param {Object} env
 * @param {URL} url
 * @param {import('../services/scopes.js').Scope} scope
 * @param {{ contentType?: string, cacheControl?: string, overwrite?: boolean, origin?: string }} options
 */
export async function runUpload(request, env, url, scope, options) {
	const key = url.searchParams.get('key') || '';
	const uploadId = url.searchParams.get('uploadId') || '';
	if (request.method === 'DELETE') return cancelUpload(env, scope, key, uploadId);
	if (request.method === 'PUT') {
		// Streamed to R2, which has to know the length.
		const body = Number(request.headers.get('Content-Length')) > 0 ? request.body : null;
		if (!body) return { ok: false, code: 'BAD_UPLOAD', key };
		return storePart(env, scope, { key, uploadId, part: Number(url.searchParams.get('part')), body });
	}
	if (!uploadId) return startUpload(env, scope, { key, ...options });
	const sent = await request.json().catch(() => null);
	return finishUpload(env, scope, { key, uploadId, parts: sent?.parts, ...options });
}

/** POST | PUT | DELETE /api/objects/upload, with the headers of PUT /api/objects on both POSTs. */
export async function handleUploadApi(request, env, url) {
	const scope = await resolveScope(request, url, env);
	if (!scope) return unauthorized();
	const result = await runUpload(request, env, url, scope, {
		contentType: url.searchParams.has('uploadId') ? undefined : request.headers.get('Content-Type') || undefined,
		cacheControl: request.headers.get('X-DXD-Cache-Control') || undefined,
		overwrite: request.headers.get('X-DXD-Overwrite') !== 'false',
		origin: url.origin,
	});
	if (!result.ok) return objectFailResponse(result);
	return new Response(JSON.stringify(result), { status: request.method === 'POST' ? 201 : 200, headers: jsonHeaders() });
}

/**
 * GET /api/objects?key=... (auth required) — inspect metadata / pull for tools
 * Public consumers should GET https://cdn…/{key} directly (no auth).
 */
export async function handleGetObjectApi(request, env, url) {
	const scope = await resolveScope(request, url, env);
	if (!scope) return unauthorized();

	const key = url.searchParams.get('key') || '';
	const as = url.searchParams.get('as') || 'meta';

	if (as === 'body') {
		const result = await loadObjectBody(env, scope, key);
		if (!result.ok) return objectFailResponse(result);
		const headers = new Headers({
			'Content-Type': result.object.httpMetadata?.contentType || 'application/octet-stream',
			'Cache-Control': 'no-store',
			...getCorsHeaders(),
		});
		if (Number.isFinite(result.object.size)) {
			headers.set('Content-Length', String(result.object.size));
		}
		return new Response(result.object.body, { headers });
	}

	const result = await loadObjectMeta(env, scope, key, url.origin);
	if (!result.ok) return objectFailResponse(result);

	const { ok: _ok, ...meta } = result;
	return new Response(JSON.stringify(meta), {
		headers: jsonHeaders(),
	});
}

/**
 * HEAD /api/objects?key=…
 *
 * Existence and freshness without a body, for CI and `curl -I`. The metadata
 * travels in headers because a HEAD response cannot carry the JSON that
 * `GET …&as=meta` returns.
 */
export async function handleHeadObjectApi(request, env, url) {
	const scope = await resolveScope(request, url, env);
	if (!scope) return new Response(null, { status: 401, headers: jsonHeaders() });

	const result = await loadObjectMeta(env, scope, url.searchParams.get('key') || '', url.origin);
	if (!result.ok) {
		return new Response(null, { status: objectErrorStatus(result.code), headers: jsonHeaders() });
	}

	const headers = new Headers(jsonHeaders());
	headers.set('ETag', result.etag);
	headers.set('Last-Modified', new Date(result.uploaded).toUTCString());
	headers.set('X-DXD-Object-Key', result.key);
	headers.set('X-DXD-Object-Size', String(result.size));
	if (result.contentType) headers.set('X-DXD-Content-Type', result.contentType);
	if (result.cacheControl) headers.set('X-DXD-Cache-Control', result.cacheControl);
	if (result.sha256) headers.set('X-DXD-SHA256', result.sha256);

	return new Response(null, { status: 200, headers });
}

/**
 * DELETE /api/objects?key=…
 *
 * Needs the `delete` op in the token scope, which app tokens do not have by
 * default. Purges the key's cached response on the way out.
 */
export async function handleDeleteObjectApi(request, env, url) {
	const scope = await resolveScope(request, url, env);
	if (!scope) return unauthorized();

	const result = await removeObject(env, scope, url.searchParams.get('key') || '');
	if (!result.ok) return objectFailResponse(result);

	return new Response(JSON.stringify({ ok: true, key: result.key, purged: result.purged }), {
		headers: jsonHeaders(),
	});
}

/**
 * GET /api/objects/list?prefix=&cursor=&limit=&delimiter=
 *
 * One R2 page at a time with the cursor to continue. `prefix` may be omitted by
 * an operator token (whole bucket) or by a token with exactly one prefix.
 */
export async function handleListObjectsApi(request, env, url) {
	const scope = await resolveScope(request, url, env);
	if (!scope) return unauthorized();

	const result = await listObjects(env, scope, {
		prefix: url.searchParams.get('prefix') || '',
		cursor: url.searchParams.get('cursor') || '',
		limit: url.searchParams.get('limit'),
		delimiter: url.searchParams.get('delimiter') || '',
	});
	if (!result.ok) return objectFailResponse(result);

	const { ok: _ok, ...page } = result;
	return new Response(JSON.stringify(page), { headers: jsonHeaders() });
}
