/**
 * Admin panel: `/admin` (the page) and `/admin/api/*` (what the page calls).
 *
 * Everything here sits behind Cloudflare Access and re-verifies the Access JWT
 * on every request (src/services/access.js). The browser never holds
 * `UPLOAD_PASSWORD` or any other bucket credential: the signed-in person's
 * identity is the credential, and the Worker acts on the bucket for them.
 */

import { runUpload } from './objects-api.js';
import {
	ANALYTICS_KEY_PREFIX,
	IMMUTABLE_CACHE_CONTROL,
	LEGACY_ANALYTICS_KEY_PREFIX,
	MUTABLE_CACHE_CONTROL,
} from '../config/constants.js';
import { verifyAccess } from '../services/access.js';
import { getCombinedFileStats } from '../services/analytics.js';
import { listActivity, listVersions, recordActivity } from '../services/history.js';
import {
	moveObject,
	normalizeObjectKey,
	objectErrorMessage,
	objectErrorStatus,
	publicOrigin,
	removeObject,
	restoreVersion,
	storeObject,
} from '../services/objects.js';
import { ALL_PREFIXES, OBJECT_OPS } from '../services/scopes.js';
import { listTokens, mintToken, revokeToken } from '../services/tokens.js';
import { loadTraffic, requestedPaths } from '../services/traffic.js';
import geistFont from '../templates/fonts/geist.woff2';
import jetbrainsMonoFont from '../templates/fonts/jetbrains-mono.woff2';
import adminDevFixtures from '../templates/html/admin-dev-fixtures.html';
import adminHtml from '../templates/html/admin.html';
import { MAX_LIST_PAGES } from '../utils/files.js';
import { purgeObjectKey } from '../utils/purge.js';
import { listNonReservedObjects } from '../utils/r2.js';

/** Sent by the page on every write; a cross-site form cannot set it. */
const CSRF_HEADER = 'X-DXD-Admin';

/** How much of a file the text preview reads. */
const PREVIEW_BYTES = 64 * 1024;

/** Counter objects read per usage page. Stays under the 50-subrequest floor. */
const USAGE_PAGE_SIZE = 40;

/** The page's typefaces (both OFL, see src/templates/fonts/LICENSE.txt). */
const FONTS = new Map([
	['/admin/fonts/geist.woff2', geistFont],
	['/admin/fonts/jetbrains-mono.woff2', jetbrainsMonoFont],
]);

const SECURITY_HEADERS = {
	'Cache-Control': 'private, no-store',
	'X-Content-Type-Options': 'nosniff',
	'X-Frame-Options': 'DENY',
	'Referrer-Policy': 'no-referrer',
	'Cross-Origin-Opener-Policy': 'same-origin',
};

/** @param {string} text */
function escapeHtml(text) {
	return String(text)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function json(body, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json', ...SECURITY_HEADERS },
	});
}

function messagePage(status, title, detail) {
	const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
	const html = `<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#090909"><title>DXD CDN — Admin</title><style nonce="${nonce}">body{margin:0;min-height:100vh;box-sizing:border-box;padding:clamp(24px,6vw,72px);background:#090909;color:#c3c6c9;font:16px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif}svg{display:block;width:40px;height:32px}h1{margin:clamp(48px,12vh,120px) 0 20px;max-width:14ch;font-size:clamp(40px,7vw,80px);font-weight:500;line-height:1.04;letter-spacing:-.05em;color:#f5f5f3;text-wrap:balance}p{margin:0;max-width:56ch;padding-top:20px;border-top:1px solid #34373c}</style><body><svg viewBox="0 0 40 32" fill="#fa5025" role="img" aria-label="Design X Develop"><path d="M0 0H5C14.4 0 18.8 6.5 18.8 16S14.4 32 5 32H0L11.5 16Z"/><path d="M0 0H5C14.4 0 18.8 6.5 18.8 16S14.4 32 5 32H0L11.5 16Z" transform="translate(40 0) scale(-1 1)"/></svg><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></main></body></html>`;
	return new Response(html, {
		status,
		headers: {
			'Content-Type': 'text/html; charset=utf-8',
			'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; frame-ancestors 'none'`,
			...SECURITY_HEADERS,
		},
	});
}

const DENIED = {
	'not-configured': [
		'Admin panel is not set up',
		'Cloudflare Access is not configured for this Worker, so the panel stays closed. Set ACCESS_TEAM_DOMAIN and ACCESS_AUD (see docs/admin-panel.md).',
	],
	'keys-unavailable': ['Sign-in is temporarily unavailable', 'Cloudflare Access signing keys could not be loaded. Try again shortly.'],
	'no-email': ['Not allowed', 'This panel is for signed-in people, not service tokens.'],
};

function denied(result, wantsJson) {
	const [title, detail] = DENIED[result.reason] || [
		'Sign-in required',
		'This page is only reachable through Cloudflare Access. Open it at the CDN admin address and sign in.',
	];
	if (wantsJson) return json({ error: title }, result.status);
	return messagePage(result.status, title, detail);
}

/**
 * Origin where public CDN assets are served. In development (local `wrangler dev`),
 * assets live on the same origin as `/admin`; in production they live on `PUBLIC_ORIGIN`
 * (`https://cdn.designxdevelop.com`), separated from `cdn-admin.designxdevelop.com`.
 * @param {Object} env
 * @param {URL} url
 * @returns {string}
 */
function assetOriginFor(env, url) {
	if (env?.ENVIRONMENT === 'development') return url.origin;
	return publicOrigin(env);
}

/**
 * The page. A fresh nonce per response is the only thing allowed to run script
 * or apply styles, so an object name or anything else rendered into the page
 * cannot become code.
 * @param {Object} env
 * @param {URL} url
 */
function page(env, url) {
	const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
	const assetOrigin = assetOriginFor(env, url);
	const mediaSources = assetOrigin === url.origin ? "'self'" : `'self' ${assetOrigin}`;
	const csp = [
		"default-src 'none'",
		`script-src 'nonce-${nonce}'`,
		`style-src 'nonce-${nonce}'`,
		"font-src 'self'",
		`img-src ${mediaSources}`,
		`media-src ${mediaSources}`,
		"connect-src 'self'",
		"base-uri 'none'",
		"form-action 'none'",
		"frame-ancestors 'none'",
	].join('; ');
	// Worst-case data toggle for local checks only; production never sends it.
	const fixtures = env?.ENVIRONMENT === 'development' ? adminDevFixtures : '';
	const html = adminHtml
		.replace('<!--DEV_FIXTURES-->', fixtures)
		.replace(/{{NONCE}}/g, nonce)
		.replace(/{{PUBLIC_ORIGIN}}/g, escapeHtml(assetOrigin));
	return new Response(html, {
		headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp, ...SECURITY_HEADERS },
	});
}

/**
 * Whole-bucket scope carrying who is acting, so the existing `object stored` /
 * `object deleted` log lines name the person. Only an owner's scope includes
 * `delete`, so the storage layer itself refuses a delete from anyone else.
 */
function scopeFor(identity) {
	const ops = identity.owner ? [...OBJECT_OPS] : OBJECT_OPS.filter((op) => op !== 'delete');
	return { app: `admin:${identity.email}`, prefixes: [ALL_PREFIXES], ops };
}

function objectFail(result) {
	return json({ error: objectErrorMessage(result.code), code: result.code, key: result.key }, objectErrorStatus(result.code));
}

/**
 * Every uploaded object (or a subtree via optional `?prefix=`) with the fields
 * the panel shows. Jumps past `_cdn/` and `analytics/` in O(1) so large history
 * tables never crowd out user files.
 */
async function listFiles(env, url) {
	const prefix = (url.searchParams.get('prefix') || '').replace(/^\/+/, '');
	const listed = await listNonReservedObjects(env.CDN_BUCKET, {
		prefix,
		maxPages: MAX_LIST_PAGES,
		include: ['httpMetadata'],
	});
	const objects = listed.objects.map((object) => ({
		key: object.key,
		size: object.size,
		uploaded: object.uploaded instanceof Date ? object.uploaded.toISOString() : object.uploaded,
		type: object.httpMetadata?.contentType || null,
		cache: object.httpMetadata?.cacheControl || null,
	}));
	return { objects, truncated: listed.truncated };
}

/** One page of request counters under a key prefix, for the Usage tab. */
async function listUsage(env, url) {
	const prefix = (url.searchParams.get('prefix') || '').replace(/^\/+/, '');
	const listed = await env.CDN_BUCKET.list({
		prefix: `${ANALYTICS_KEY_PREFIX}${prefix}`,
		cursor: url.searchParams.get('cursor') || undefined,
		limit: USAGE_PAGE_SIZE,
	});

	const counters = await Promise.all(
		listed.objects.map(async (entry) => {
			const key = entry.key.slice(ANALYTICS_KEY_PREFIX.length).replace(/\.json$/, '');
			try {
				const obj = await env.CDN_BUCKET.get(entry.key);
				if (!obj) return { key, requestCount: 0, firstServed: null, lastServed: null };
				const stats = JSON.parse(await obj.text());
				return {
					key,
					requestCount: Number(stats.requestCount) || 0,
					firstServed: stats.firstServed || null,
					lastServed: stats.lastServed || null,
				};
			} catch {
				return { key, requestCount: 0, firstServed: null, lastServed: null };
			}
		}),
	);

	return { counters, cursor: listed.truncated ? listed.cursor : null };
}

/**
 * When each file was last served through the Worker, for the clean-up view.
 * A counter object is rewritten on every counted request, so its own upload
 * time is the last-served time and one listing answers for the whole bucket.
 */
async function lastServed(env) {
	/** @type {Record<string, string>} */
	const served = {};
	let truncated = false;
	for (const prefix of [LEGACY_ANALYTICS_KEY_PREFIX, ANALYTICS_KEY_PREFIX]) {
		let cursor;
		for (let pageNumber = 0; ; pageNumber++) {
			if (pageNumber >= MAX_LIST_PAGES) {
				truncated = true;
				break;
			}
			const listed = await env.CDN_BUCKET.list({ prefix, cursor, limit: 1000 });
			for (const entry of listed.objects) {
				const key = entry.key.slice(prefix.length).replace(/\.json$/, '');
				const at = entry.uploaded instanceof Date ? entry.uploaded.toISOString() : String(entry.uploaded);
				if (!served[key] || served[key] < at) served[key] = at;
			}
			if (!listed.truncated) break;
			cursor = listed.cursor;
		}
	}
	return { served, truncated };
}

/** App tokens: owners only, and the only place the panel ever returns a token. */
async function tokens(request, env, url, identity) {
	if (!identity.owner) return json({ error: 'Only an owner can manage app tokens' }, 403);
	const actor = `admin:${identity.email}`;

	if (request.method === 'GET') return json({ tokens: await listTokens(env) });

	if (request.method === 'POST') {
		let input;
		try {
			input = await request.json();
		} catch {
			return json({ error: 'Invalid request' }, 400);
		}
		const minted = await mintToken(env, input, identity.email);
		if (!minted.ok) return json({ error: minted.error }, 400);
		console.log('app token created', { app: actor, token: minted.app, prefixes: minted.prefixes, ops: minted.ops });
		await recordActivity(env, { actor, action: 'token-create', key: minted.app });
		return json(minted, 201);
	}

	if (request.method === 'DELETE') {
		const revoked = await revokeToken(env, url.searchParams.get('id') || '');
		if (!revoked.ok) return json({ error: revoked.error }, revoked.status);
		console.log('app token revoked', { app: actor, token: revoked.app });
		await recordActivity(env, { actor, action: 'token-revoke', key: revoked.app });
		return json({ ok: true });
	}

	return json({ error: 'Not found' }, 404);
}

/**
 * The first part of a file as plain text, for the code preview. Always
 * `text/plain` with nosniff, so stored HTML or SVG can never run on the admin
 * origin.
 */
async function preview(env, url) {
	const key = normalizeObjectKey(url.searchParams.get('key') || '');
	if (!key) return json({ error: 'Invalid or missing key' }, 400);
	const object = await env.CDN_BUCKET.get(key, { range: { offset: 0, length: PREVIEW_BYTES } });
	if (!object) return json({ error: 'Not found' }, 404);
	return new Response(object.body, {
		headers: {
			'Content-Type': 'text/plain; charset=utf-8',
			'Content-Security-Policy': "default-src 'none'; sandbox",
			'X-DXD-Truncated': String(object.size > PREVIEW_BYTES),
			...SECURITY_HEADERS,
		},
	});
}

async function upload(request, env, url, identity) {
	const policy = url.searchParams.get('cache') === 'immutable' ? IMMUTABLE_CACHE_CONTROL : MUTABLE_CACHE_CONTROL;
	const result = await storeObject(env, scopeFor(identity), {
		key: url.searchParams.get('key') || '',
		// Streamed straight to R2; the browser sends a Content-Length for a File.
		body: request.body ?? '',
		contentType: request.headers.get('Content-Type') || undefined,
		cacheControl: policy,
		overwrite: url.searchParams.get('overwrite') === 'true',
		origin: assetOriginFor(env, url),
	});
	if (!result.ok) {
		await request.body?.cancel?.().catch(() => {});
		return objectFail(result);
	}
	return json(result, 201);
}

/**
 * @param {Request} request
 * @param {Object} env
 * @param {URL} url
 * @returns {Promise<Response>}
 */
export async function handleAdmin(request, env, url) {
	const isApi = url.pathname.startsWith('/admin/api/');
	const access = await verifyAccess(request, env);
	if (!access.ok) return denied(access, isApi);
	const { identity } = access;

	if (!isApi) {
		const font = FONTS.get(url.pathname);
		if (font && request.method === 'GET') {
			// `private` keeps it out of the shared edge cache, which sits in front of the sign-in check.
			// A changed font needs a new file name: browsers keep this one for a year.
			return new Response(font, {
				headers: { ...SECURITY_HEADERS, 'Content-Type': 'font/woff2', 'Cache-Control': 'private, max-age=31536000, immutable' },
			});
		}
		if (url.pathname !== '/admin' && url.pathname !== '/admin/') return messagePage(404, 'Not found', 'There is no admin page here.');
		if (request.method !== 'GET' && request.method !== 'HEAD') return messagePage(405, 'Method not allowed', '');
		return page(env, url);
	}

	const route = url.pathname.slice('/admin/api/'.length);
	const isWrite = request.method !== 'GET' && request.method !== 'HEAD';

	// Writes must come from the panel itself. The Access cookie alone is not
	// enough: another site could otherwise ride it with a cross-site request.
	if (isWrite && (request.headers.get('Origin') !== url.origin || request.headers.get(CSRF_HEADER) !== '1')) {
		return json({ error: 'Cross-site request refused' }, 403);
	}

	const assetOrigin = assetOriginFor(env, url);

	if (route === 'me' && request.method === 'GET') {
		return json({ email: identity.email, canDelete: identity.owner, publicOrigin: assetOrigin });
	}

	if (route === 'files' && request.method === 'GET') {
		return json(await listFiles(env, url));
	}

	if (route === 'stats' && request.method === 'GET') {
		const key = normalizeObjectKey(url.searchParams.get('key') || '');
		if (!key) return json({ error: 'Invalid or missing key' }, 400);
		return json(await getCombinedFileStats(env, key));
	}

	if (route === 'preview' && request.method === 'GET') {
		return preview(env, url);
	}

	if (route === 'move' && request.method === 'POST') {
		if (!identity.owner) return json({ error: 'Only an owner can rename or move files' }, 403);
		const result = await moveObject(
			env,
			scopeFor(identity),
			url.searchParams.get('from') || '',
			url.searchParams.get('to') || '',
			assetOrigin,
		);
		if (!result.ok) return objectFail(result);
		return json(result);
	}

	if (route === 'versions' && request.method === 'GET') {
		const key = normalizeObjectKey(url.searchParams.get('key') || '');
		if (!key) return json({ error: 'Invalid or missing key' }, 400);
		return json({ versions: await listVersions(env, key) });
	}

	if (route === 'restore' && request.method === 'POST') {
		const result = await restoreVersion(
			env,
			scopeFor(identity),
			url.searchParams.get('key') || '',
			url.searchParams.get('version') || '',
			assetOrigin,
		);
		if (!result.ok) return objectFail(result);
		return json(result);
	}

	if (route === 'activity' && request.method === 'GET') {
		return json(await listActivity(env, url.searchParams.get('cursor') || ''));
	}

	if (route === 'tokens') {
		return tokens(request, env, url, identity);
	}

	if (route === 'traffic' && request.method === 'GET') {
		return json(await loadTraffic(env, url.searchParams.get('range') || '24h'));
	}

	if (route === 'unused' && request.method === 'GET') {
		const [counters, edge] = await Promise.all([lastServed(env), requestedPaths(env)]);
		return json({ ...counters, edge });
	}

	if (route === 'usage' && request.method === 'GET') {
		return json(await listUsage(env, url));
	}

	if (route === 'objects' && request.method === 'PUT') {
		return upload(request, env, url, identity);
	}

	// A file too big for one request.
	if (route === 'upload' && ['POST', 'PUT', 'DELETE'].includes(request.method)) {
		const result = await runUpload(request, env, url, scopeFor(identity), {
			contentType: url.searchParams.has('uploadId') ? undefined : request.headers.get('Content-Type') || undefined,
			cacheControl: url.searchParams.get('cache') === 'immutable' ? IMMUTABLE_CACHE_CONTROL : MUTABLE_CACHE_CONTROL,
			overwrite: url.searchParams.get('overwrite') === 'true',
			origin: assetOrigin,
		});
		if (!result.ok) return objectFail(result);
		return json(result, request.method === 'POST' ? 201 : 200);
	}

	if (route === 'objects' && request.method === 'DELETE') {
		if (!identity.owner) return json({ error: 'Only an owner can delete files' }, 403);
		const result = await removeObject(env, scopeFor(identity), url.searchParams.get('key') || '');
		if (!result.ok) return objectFail(result);
		return json({ ok: true, key: result.key, purged: result.purged });
	}

	if (route === 'purge' && request.method === 'POST') {
		const key = normalizeObjectKey(url.searchParams.get('key') || '');
		if (!key) return json({ error: 'Invalid or missing key' }, 400);
		const outcome = await purgeObjectKey(key);
		const actor = `admin:${identity.email}`;
		console.log('cache purged by hand', { app: actor, key, purged: outcome.purged, reason: outcome.reason });
		await recordActivity(env, { actor, action: 'purge', key });
		return json({ key, purged: outcome.purged, reason: outcome.reason || null });
	}

	return json({ error: 'Not found' }, 404);
}
