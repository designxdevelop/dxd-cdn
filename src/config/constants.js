export const CONTENT_TYPES = {
	js: 'application/javascript; charset=utf-8',
	mjs: 'application/javascript; charset=utf-8',
	css: 'text/css; charset=utf-8',
	html: 'text/html; charset=utf-8',
	htm: 'text/html; charset=utf-8',
	json: 'application/json; charset=utf-8',
	map: 'application/json; charset=utf-8',
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	svg: 'image/svg+xml',
	webp: 'image/webp',
	avif: 'image/avif',
	ico: 'image/x-icon',
	woff: 'font/woff',
	woff2: 'font/woff2',
	ttf: 'font/ttf',
	otf: 'font/otf',
	eot: 'application/vnd.ms-fontobject',
	pdf: 'application/pdf',
	txt: 'text/plain; charset=utf-8',
	md: 'text/markdown; charset=utf-8',
	csv: 'text/csv; charset=utf-8',
	xml: 'text/xml; charset=utf-8',
	yaml: 'text/yaml; charset=utf-8',
	yml: 'text/yaml; charset=utf-8',
	mp4: 'video/mp4',
	webm: 'video/webm',
	mov: 'video/quicktime',
	mp3: 'audio/mpeg',
	m4a: 'audio/mp4',
	ogg: 'audio/ogg',
	wav: 'audio/wav',
	wasm: 'application/wasm',
	zip: 'application/zip',
};

export const PREVIEW_TYPES = new Set([
	'pdf',
	'html',
	'htm',
	'jpg',
	'jpeg',
	'png',
	'gif',
	'svg',
	'webp',
	'avif',
	'ico',
	'mp4',
	'webm',
	'mov',
	'mp3',
	'm4a',
	'ogg',
	'wav',
	'js',
	'mjs',
	'css',
	'json',
	'txt',
	'md',
	'csv',
	'xml',
	'yaml',
	'yml',
]);

/** Media extensions served through the Range-capable streaming handler. */
export const STREAMABLE_TYPES = new Set(['mp4', 'webm', 'mov', 'mp3', 'm4a', 'ogg', 'wav']);

/** MIME types served with a restrictive sandbox CSP so active markup cannot run on the CDN origin. */
export const SANDBOXED_PUBLIC_TYPES = new Set(['image/svg+xml', 'text/xml', 'application/xml']);

/**
 * Prefixes the platform owns. Tenants cannot write them through the Objects API
 * and the public path will not serve them, so platform bookkeeping can never
 * collide with — or be forged by — an app's keys.
 */
export const RESERVED_KEY_PREFIXES = ['api/', 'admin/', '_cdn/', 'analytics/', 'gh/'];

/**
 * Exact top-level keys owned by platform routes or reserved namespaces.
 */
export const RESERVED_EXACT_KEYS = new Set([
	'api',
	'admin',
	'_cdn',
	'analytics',
	'gh',
	'upload',
	'browse',
	'convert',
	'speed-test',
	'favicon.ico',
]);

/**
 * Cap object keys below R2's 1024-byte limit so derived keys
 * (`_cdn/versions/<key>?<22-char-id>`, `_cdn/analytics/<key>.json`) always fit.
 */
export const MAX_OBJECT_KEY_BYTES = 900;

/**
 * Returns true if `key` falls inside any platform-reserved prefix or exact root
 * (both raw and percent-decoded forms).
 * @param {string} key
 * @returns {boolean}
 */
export function isReservedKey(key) {
	const raw = String(key || '').replace(/^\/+/, '').replace(/\\/g, '/');
	if (!raw) return false;
	const check = (value) => RESERVED_EXACT_KEYS.has(value) || RESERVED_KEY_PREFIXES.some((prefix) => value.startsWith(prefix));
	if (check(raw)) return true;
	try {
		const decoded = decodeURIComponent(raw).replace(/^\/+/, '').replace(/\\/g, '/');
		if (decoded !== raw && check(decoded)) return true;
	} catch {
		// Malformed percent-encoding; rely on the raw check above.
	}
	return false;
}

/**
 * Extract the lowercase file extension from the basename only.
 * Returns `''` when the filename has no extension (even if a parent folder contains a dot).
 * @param {string} key
 * @returns {string}
 */
export function fileExtension(key) {
	const base = String(key || '').split('/').pop() || '';
	const dot = base.lastIndexOf('.');
	return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/** Where request counters live. Under a reserved prefix, so it is not tenant-writable. */
export const ANALYTICS_KEY_PREFIX = '_cdn/analytics/';

/** Previous copies of replaced and deleted objects: `<prefix><key>?<version id>`. */
export const VERSIONS_KEY_PREFIX = '_cdn/versions/';

/** One empty object per logged change, newest first; the event is its custom metadata. */
export const ACTIVITY_KEY_PREFIX = '_cdn/activity/';

/** App tokens made in the admin panel: `<prefix><sha256(token)>.json` holding the scope. */
export const TOKENS_KEY_PREFIX = '_cdn/tokens/';

/** Pre-`_cdn/` analytics location, still read so existing counters are not lost. */
export const LEGACY_ANALYTICS_KEY_PREFIX = 'analytics/';

export const DEFAULT_GITHUB_OWNER = 'austin-thesing';
// Tried when a repo or file is not under the default owner. Only its public files are served.
export const FALLBACK_GITHUB_OWNER = 'designxdevelop';
export const GITHUB_CACHE_TTL = 300000; // 5 minutes in milliseconds

/** Public origin used in RPC/service-binding responses (HTTP handlers use the request origin). */
export const DEFAULT_CDN_ORIGIN = 'https://cdn.designxdevelop.com';

/**
 * Mutable live URLs. Browsers revalidate on each navigation.
 */
export const MUTABLE_CACHE_CONTROL = 'public, max-age=0, must-revalidate';

/** Hashed / versioned snapshots that never change at that key. */
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
