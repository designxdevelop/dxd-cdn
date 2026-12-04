import { CONTENT_TYPES, IMMUTABLE_CACHE_CONTROL, SANDBOXED_PUBLIC_TYPES, fileExtension } from '../config/constants.js';
import { getFileFromGitHub } from '../services/github.js';
import { applyPublicCacheHeaders } from '../utils/cache.js';

/**
 * Apply shared security headers for GitHub proxy responses.
 * Cloudflare's edge handles Brotli/Gzip transparently, so we never manually
 * pre-compress responses here (which risked `Vary` cache poisoning).
 * @param {Headers} headers
 * @param {string} contentType
 */
function applyProxySecurityHeaders(headers, contentType) {
	headers.set('X-Content-Type-Options', 'nosniff');
	const mime = contentType.split(';')[0].trim().toLowerCase();
	if (SANDBOXED_PUBLIC_TYPES.has(mime)) {
		headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
	}
}

export async function handleR2Response(r2Object, extension, request) {
	const contentType = CONTENT_TYPES[extension] || r2Object.httpMetadata?.contentType || 'text/plain; charset=utf-8';
	const headers = new Headers({
		'Content-Type': contentType,
		'Content-Disposition': 'inline',
		'Access-Control-Allow-Origin': '*',
		'Access-Control-Expose-Headers': 'Content-Length, Content-Type, ETag',
	});
	applyProxySecurityHeaders(headers, contentType);
	applyPublicCacheHeaders(
		headers,
		{
			...r2Object,
			httpMetadata: {
				...r2Object.httpMetadata,
				cacheControl: IMMUTABLE_CACHE_CONTROL,
			},
		},
		r2Object.key,
	);
	if (Number.isFinite(r2Object.size)) {
		headers.set('Content-Length', String(r2Object.size));
	}

	if (request.method === 'HEAD') {
		try {
			await r2Object.body?.cancel?.();
		} catch {
			// ignore
		}
		return new Response(null, { headers });
	}

	return new Response(r2Object.body, { headers });
}

export async function handleGitHubResponse(repo, version, filePath, env, shouldMinify, request) {
	const content = await getFileFromGitHub(repo, version, filePath, env, shouldMinify);
	const extension = fileExtension(filePath);
	const contentType = CONTENT_TYPES[extension] || 'text/plain; charset=utf-8';

	const headers = new Headers({
		'Content-Type': contentType,
		'X-Served-From': 'GitHub',
		'Content-Disposition': 'inline',
		'Access-Control-Allow-Origin': '*',
		'Access-Control-Expose-Headers': 'Content-Length, Content-Type, ETag',
	});
	applyProxySecurityHeaders(headers, contentType);
	applyPublicCacheHeaders(
		headers,
		{
			httpMetadata: { cacheControl: IMMUTABLE_CACHE_CONTROL },
		},
		`${repo}/${version}/${filePath}`,
	);

	// Content-derived ETag so `latest` updates produce a fresh ETag instead of a static one.
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
	const hex = [...new Uint8Array(digest)]
		.slice(0, 16)
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('');
	headers.set('ETag', `"${hex}"`);

	if (request.method === 'HEAD') {
		return new Response(null, { headers });
	}

	return new Response(content, { headers });
}
