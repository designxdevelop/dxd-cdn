/**
 * DXD CDN - Cloudflare Worker
 *
 * A hybrid CDN that supports:
 * 1. Admin panel for uploads and browsing, isolated on its own origin behind Cloudflare Access
 * 2. Programmatic Objects API (/api/objects) and CdnObjects service binding
 * 3. GitHub proxy with versioning and minification, under /gh/
 * 4. Direct R2 file serving with Range media streaming and Workers Analytics Engine telemetry
 */

import {
	CONTENT_TYPES,
	IMMUTABLE_CACHE_CONTROL,
	MUTABLE_CACHE_CONTROL,
	PREVIEW_TYPES,
	SANDBOXED_PUBLIC_TYPES,
	STREAMABLE_TYPES,
	fileExtension,
	isReservedKey,
} from './config/constants.js';
import { handleAdmin } from './handlers/admin.js';
import { handleDeleteFileApi, handleFileContentApi, handleFileStatsApi, handleFilesApi } from './handlers/api.js';
import {
	handleDeleteObjectApi,
	handleGetObjectApi,
	handleHeadObjectApi,
	handleListObjectsApi,
	handlePutObjectApi,
	handleUploadApi,
} from './handlers/objects-api.js';
import { handleGitHubResponse, handleR2Response } from './handlers/responses.js';
import { attachmentDisposition, handleMediaStream } from './handlers/streaming.js';
import { PUBLIC_READ_METHODS, isGitHubProxyPath, legacyGitHubProxyPathname, parseGitHubProxyPath } from './routing.js';
import { recordServe } from './services/analytics.js';
import { CdnObjects } from './services/cdn-objects.js';
import { getLatestRelease, isAllowedGithubRepo, isValidGithubProxyTarget } from './services/github.js';
import { pruneHistory } from './services/history.js';
import { adminOrigin } from './services/objects.js';
import { handleSpecialPages } from './templates/pages.js';
import {
	applyPublicCacheHeaders,
	cacheHeadersForObject,
	getPreconditionStatus,
	liveEdgeMaxAge,
	notModifiedResponse,
	preconditionResponse,
} from './utils/cache.js';
import { getCorsHeaders, handleCorsPreflightRequest, jsonApiHeaders } from './utils/cors.js';
import { failedOnlyIfStatus, getR2Object, hasR2Body, headR2Object } from './utils/r2.js';

export { CdnObjects };

/**
 * Route table for `/api/*` endpoints so every API path returns a consistent
 * 405 with an accurate `Allow` header rather than falling through to R2.
 * @type {Record<string, Record<string, (request: Request, env: Object, url: URL) => Promise<Response>>>}
 */
const API_ROUTES = {
	'/api/files': {
		GET: (request, env, url) => handleFilesApi(request, url, env),
	},
	'/api/file-stats': {
		GET: (request, env, url) => handleFileStatsApi(request, url, env),
	},
	'/api/file-content': {
		GET: (request, env, url) => handleFileContentApi(request, url, env),
	},
	'/api/delete-file': {
		DELETE: (request, env, url) => handleDeleteFileApi(request, url, env),
	},
	'/api/objects': {
		GET: handleGetObjectApi,
		HEAD: handleHeadObjectApi,
		PUT: handlePutObjectApi,
		DELETE: handleDeleteObjectApi,
	},
	'/api/objects/upload': {
		POST: handleUploadApi,
		PUT: handleUploadApi,
		DELETE: handleUploadApi,
	},
	'/api/objects/list': {
		GET: handleListObjectsApi,
	},
};

const ADMIN_NO_STORE_HEADERS = {
	'Cache-Control': 'private, no-store',
	'X-Content-Type-Options': 'nosniff',
	'X-Frame-Options': 'DENY',
};

export default {
	/** Nightly: expire kept versions and old activity (the cron in wrangler.toml). */
	async scheduled(_controller, env, ctx) {
		ctx.waitUntil(
			pruneHistory(env).catch((error) => {
				console.error('Scheduled history prune failed:', { error: error instanceof Error ? error.message : String(error) });
			}),
		);
	},

	async fetch(request, env, ctx) {
		try {
			const url = new URL(request.url);
			const path = url.pathname.slice(1); // Remove leading slash
			const configuredAdminOrigin = adminOrigin(env);
			const isAdminHost = Boolean(configuredAdminOrigin && url.origin === configuredAdminOrigin);

			// ========== DEDICATED ADMIN ORIGIN (cdn-admin.designxdevelop.com) ==========
			// Never serve public R2 assets, /gh/, /convert, /speed-test, or permissive CORS on the admin origin.
			if (isAdminHost) {
				if (request.method === 'OPTIONS') {
					return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD, PUT, POST, DELETE', ...ADMIN_NO_STORE_HEADERS } });
				}
				if (path === 'favicon.ico') {
					return new Response(null, { status: 204 });
				}
				if (url.pathname === '/') {
					if (request.method === 'GET' || request.method === 'HEAD') {
						return new Response(null, { status: 302, headers: { Location: '/admin', ...ADMIN_NO_STORE_HEADERS } });
					}
					return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD', ...ADMIN_NO_STORE_HEADERS } });
				}
				if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
					return handleAdmin(request, env, url);
				}
				return new Response('Not found', {
					status: 404,
					headers: { 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", ...ADMIN_NO_STORE_HEADERS },
				});
			}

			// ========== ADMIN ROUTES ON PUBLIC ORIGIN ==========
			if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
				// Never emit Access-Control-Allow-Origin: * on /admin/* preflights.
				if (request.method === 'OPTIONS') {
					return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD, PUT, POST, DELETE', ...ADMIN_NO_STORE_HEADERS } });
				}
				// When a dedicated ADMIN_ORIGIN is configured, redirect browser visits and refuse API calls on the asset origin.
				if (configuredAdminOrigin) {
					if (url.pathname.startsWith('/admin/api/')) {
						return new Response(JSON.stringify({ error: 'Admin API is only available on the admin origin' }), {
							status: 403,
							headers: { 'Content-Type': 'application/json', ...ADMIN_NO_STORE_HEADERS },
						});
					}
					if (request.method === 'GET' || request.method === 'HEAD') {
						return new Response(null, {
							status: 302,
							headers: { Location: `${configuredAdminOrigin}/admin`, ...ADMIN_NO_STORE_HEADERS },
						});
					}
					return new Response('Forbidden', { status: 403, headers: ADMIN_NO_STORE_HEADERS });
				}
				return handleAdmin(request, env, url);
			}

			// Handle CORS preflight requests for public & token-authenticated API routes
			if (request.method === 'OPTIONS') {
				return handleCorsPreflightRequest();
			}

			// Handle favicon requests
			if (path === 'favicon.ico') {
				return new Response(null, { status: 204 });
			}

			// The password pages are gone; their bookmarks land on the panel.
			if (url.pathname === '/upload' || url.pathname === '/browse') {
				if (request.method === 'GET' || request.method === 'HEAD') {
					const target = configuredAdminOrigin ? `${configuredAdminOrigin}/admin` : '/admin';
					return new Response(null, { status: 302, headers: { Location: target, 'Cache-Control': 'private, no-store' } });
				}
				return new Response('Moved to /admin', { status: 410, headers: { 'Cache-Control': 'private, no-store' } });
			}

			// ========== API ROUTES ==========
			if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
				const handlers = API_ROUTES[url.pathname];
				if (!handlers) {
					return new Response(JSON.stringify({ error: 'Not found' }), {
						status: 404,
						headers: jsonApiHeaders(),
					});
				}
				const handler = handlers[request.method];
				if (!handler) {
					return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
						status: 405,
						headers: { ...jsonApiHeaders(), Allow: Object.keys(handlers).join(', ') },
					});
				}
				return handler(request, env, url);
			}

			// ========== TOOL PAGES & ROOT ==========
			if (path === 'speed-test' || path === 'convert') {
				if (!PUBLIC_READ_METHODS.includes(request.method)) {
					return methodNotAllowed();
				}
				return handleSpecialPages(path);
			}

			if (!path) {
				if (!PUBLIC_READ_METHODS.includes(request.method)) {
					return methodNotAllowed();
				}
				return new Response('DXD CDN is running', {
					status: 200,
					headers: {
						'Content-Type': 'text/plain; charset=utf-8',
						'Cache-Control': 'public, max-age=3600',
						'X-Content-Type-Options': 'nosniff',
						...getCorsHeaders(),
					},
				});
			}

			// ========== FILE SERVING LOGIC ==========
			// /gh/:repo/:version/:file is the GitHub proxy. Everything else is an R2
			// object key, so stored Cache-Control always wins on the public path.

			if (!PUBLIC_READ_METHODS.includes(request.method)) {
				return methodNotAllowed();
			}

			if (isGitHubProxyPath(path)) {
				const proxy = parseGitHubProxyPath(path);
				if (!proxy) {
					return new Response('Invalid path format. Use: /gh/repo/version/file-path', {
						status: 400,
						headers: { 'Cache-Control': 'no-store' },
					});
				}
				return handleGitHubProxyRequest(request, env, ctx, proxy);
			}

			return handleDirectR2Request(request, env, ctx, url, path);
		} catch (error) {
			console.error('CDN Error:', {
				error: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
				url: request.url,
				method: request.method,
			});

			return new Response(JSON.stringify({ error: 'Internal Server Error' }), {
				status: 500,
				headers: jsonApiHeaders(),
			});
		}
	},
};

/**
 * Handle GitHub proxy requests (legacy functionality)
 * URL format: /gh/:repo/:version/:file
 */
async function handleGitHubProxyRequest(request, env, ctx, proxy) {
	const { repo, version } = proxy;
	const originalFilePath = proxy.filePath;

	// Never let /gh/ reach platform-reserved R2 namespaces (e.g. /gh/_cdn/tokens/...)
	// or traverse outside the configured GitHub owner/allowlist.
	if (!isValidGithubProxyTarget(repo, version, originalFilePath) || isReservedKey(`${repo}/${version}/${originalFilePath}`)) {
		return new Response('File not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
	}
	if (!isAllowedGithubRepo(repo, env)) {
		return new Response('File not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
	}

	// Only strip a trailing `.min` directly before `.js` or `.css`.
	const shouldMinify = /\.(?:min\.js|min\.css)$/.test(originalFilePath);
	const sourceFilePath = shouldMinify ? originalFilePath.replace(/\.min(\.(?:js|css))$/, '$1') : originalFilePath;
	const extension = fileExtension(sourceFilePath);

	try {
		// Check R2 mirror using the exact requested filename (`app.min.js`, not `app.js.min`).
		const r2Path = `${repo}/${version}/${originalFilePath}`;
		let r2Object = await env.CDN_BUCKET.get(r2Path);

		// If version is 'latest', also check R2 for the resolved release tag
		if (!r2Object && version === 'latest') {
			const release = await getLatestRelease(repo, env);
			const latestVersion = release.tag_name;
			const latestPath = `${repo}/${latestVersion}/${originalFilePath}`;
			if (!isReservedKey(latestPath)) {
				r2Object = await env.CDN_BUCKET.get(latestPath);
			}
		}

		let response;
		if (r2Object) {
			response = await handleR2Response(r2Object, extension, request);
		} else {
			response = await handleGitHubResponse(repo, version, sourceFilePath, env, shouldMinify, request);
		}

		const headers = new Headers(response.headers);
		const cacheControl = version === 'latest' ? MUTABLE_CACHE_CONTROL : IMMUTABLE_CACHE_CONTROL;
		for (const [name, value] of Object.entries(cacheHeadersForObject(cacheControl, liveEdgeMaxAge(env)))) {
			headers.set(name, value);
		}
		headers.set('Access-Control-Allow-Origin', '*');
		headers.set('CF-Cache-Status', r2Object ? 'R2_HIT' : 'R2_MISS');

		const etag = headers.get('ETag');
		const notModified = notModifiedResponse(request, etag, headers);
		if (notModified) {
			try {
				await response.body?.cancel?.();
			} catch {
				// ignore
			}
			return notModified;
		}

		if (request.method !== 'HEAD' && request.headers.get('Sec-Fetch-Site') !== 'same-origin') {
			recordServe(env, ctx, {
				key: `gh/${repo}/${version}/${originalFilePath}`,
				status: response.status,
				bytes: Number(headers.get('Content-Length')) || 0,
				method: request.method,
				ranged: false,
				source: 'github',
			});
		}

		return new Response(response.body, {
			headers,
			status: response.status,
			statusText: response.statusText,
		});
	} catch (error) {
		console.error('File fetch error:', {
			error: error instanceof Error ? error.message : String(error),
			repo,
			version,
			filePath: sourceFilePath,
			extension,
			shouldMinify,
		});
		return new Response('File not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
	}
}

/**
 * Resolve served Content-Type, honoring explicit stored metadata unless it is
 * missing or a generic `application/octet-stream` when the extension is known.
 * @param {R2Object} object
 * @param {string} extension
 * @returns {string}
 */
function resolvedContentType(object, extension) {
	const stored = object.httpMetadata?.contentType;
	const inferred = CONTENT_TYPES[extension];
	if (stored && (stored !== 'application/octet-stream' || !inferred)) {
		return stored;
	}
	return inferred || stored || 'application/octet-stream';
}

/**
 * Apply shared security, caching, and disposition headers for direct R2 serves.
 * @param {R2Object} object
 * @param {string} key
 * @param {Object} env
 * @param {boolean} forceDownload
 * @returns {Headers}
 */
function publicObjectHeaders(object, key, env, forceDownload) {
	const extension = fileExtension(key);
	const contentType = resolvedContentType(object, extension);
	const headers = new Headers({
		'Content-Type': contentType,
		'X-Content-Type-Options': 'nosniff',
		'Access-Control-Allow-Origin': '*',
		'Access-Control-Expose-Headers': 'ETag, Content-Length, Content-Type',
	});
	applyPublicCacheHeaders(headers, object, key, liveEdgeMaxAge(env));

	const mime = contentType.split(';')[0].trim().toLowerCase();
	if (SANDBOXED_PUBLIC_TYPES.has(mime)) {
		headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
	}

	if (forceDownload) {
		headers.set('Content-Disposition', attachmentDisposition(key));
	} else if (PREVIEW_TYPES.has(extension)) {
		headers.set('Content-Disposition', 'inline');
	}

	return headers;
}

/**
 * Handle direct R2 file requests (uploaded files)
 * URL format: /:client/:project/:env/:file or any direct path
 */
async function handleDirectR2Request(request, env, ctx, url, path) {
	const forceDownload = url.searchParams.get('download') === 'true';

	if (isReservedKey(path)) {
		return new Response('File not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
	}

	const extensionHint = fileExtension(path);

	if (STREAMABLE_TYPES.has(extensionHint)) {
		const found = await headR2Object(env.CDN_BUCKET, request, path);
		if (!found.object) {
			return objectNotFound(url, path);
		}
		return handleMediaStream(request, found.object, env, ctx, found.key, { forceDownload });
	}

	// HEAD requests never open an R2 body stream or increment request analytics.
	if (request.method === 'HEAD') {
		const found = await headR2Object(env.CDN_BUCKET, request, path);
		if (!found.object) {
			return objectNotFound(url, path);
		}
		const { object, key } = found;
		const headers = publicObjectHeaders(object, key, env, forceDownload);
		const precond = preconditionResponse(request, object, headers);
		if (precond) return precond;
		if (Number.isFinite(object.size)) {
			headers.set('Content-Length', String(object.size));
		}
		return new Response(null, { status: 200, headers });
	}

	const found = await getR2Object(env.CDN_BUCKET, request, path);
	if (!found.object) {
		return objectNotFound(url, path);
	}

	const { object, key } = found;
	const headers = publicObjectHeaders(object, key, env, forceDownload);

	if (!hasR2Body(object)) {
		const status = getPreconditionStatus(request, object) || failedOnlyIfStatus(request);
		return new Response(null, { status, headers });
	}

	const notModified = notModifiedResponse(request, object.httpEtag, headers);
	if (notModified) {
		try {
			await object.body?.cancel?.();
		} catch {
			// ignore
		}
		return notModified;
	}

	if (Number.isFinite(object.size)) {
		headers.set('Content-Length', String(object.size));
	}

	// Thumbnails and previews in the admin panel are same-origin fetches in dev;
	// skipping them keeps the clean-up view from treating a file as used just
	// because somebody looked at it in the panel.
	if (request.headers.get('Sec-Fetch-Site') !== 'same-origin') {
		recordServe(env, ctx, { key, status: 200, bytes: object.size, method: request.method, ranged: false, source: 'r2' });
	}

	return new Response(object.body, { headers });
}

/**
 * No object at this key. Pre-`/gh/` GitHub URLs are redirected rather than
 * proxied so an object at the same key always wins.
 *
 * Neither answer is cacheable: an object can be published at this key at any
 * moment, and a cached miss would hide it.
 * @param {URL} url
 * @param {string} path
 * @returns {Response}
 */
function objectNotFound(url, path) {
	const legacyPathname = legacyGitHubProxyPathname(path);
	if (legacyPathname) {
		const target = new URL(url);
		target.pathname = legacyPathname;
		return new Response(null, {
			status: 301,
			headers: {
				Location: target.toString(),
				'Cache-Control': 'no-store',
				...getCorsHeaders(),
			},
		});
	}
	return new Response('File not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * @returns {Response}
 */
function methodNotAllowed() {
	return new Response('Method Not Allowed', {
		status: 405,
		headers: { Allow: PUBLIC_READ_METHODS.join(', '), 'Cache-Control': 'no-store' },
	});
}
