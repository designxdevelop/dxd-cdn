/**
 * Scoped API tokens. One secret per app instead of one secret for the bucket.
 *
 * `APP_TOKENS` is a JSON object keyed by the lowercase hex SHA-256 of each token,
 * so the plaintext tokens only ever exist in the holders' own secret stores:
 *
 *   {
 *     "<sha256(token)>": { "app": "heard",  "prefixes": ["heard/"],      "ops": ["put", "get", "list"] },
 *     "<sha256(token)>": { "app": "studio", "prefixes": ["dxd-studio/"], "ops": ["put", "get"] }
 *   }
 *
 * Tokens made in the admin panel are stored the same way, one object per token
 * at `_cdn/tokens/<sha256(token)>.json`, so they can be added and revoked
 * without a deploy (src/services/tokens.js).
 *
 * `UPLOAD_PASSWORD` stays valid as the operator token: every op, every prefix.
 *
 * Enforcement lives in src/services/objects.js so the HTTP Objects API and the
 * CdnObjects RPC entrypoint cannot drift apart.
 */

import { TOKENS_KEY_PREFIX } from '../config/constants.js';

/** A `prefixes` entry meaning "the whole bucket". */
export const ALL_PREFIXES = '*';

/** Operations a scope can grant. */
export const OBJECT_OPS = ['put', 'get', 'list', 'delete'];

/**
 * @typedef {{ app: string, prefixes: string[], ops: string[] }} Scope
 */

/** @type {Scope} */
export const OPERATOR_SCOPE = Object.freeze({
	app: 'operator',
	prefixes: /** @type {string[]} */ (/** @type {unknown} */ (Object.freeze([ALL_PREFIXES]))),
	ops: /** @type {string[]} */ (/** @type {unknown} */ (Object.freeze([...OBJECT_OPS]))),
});

/** Single-entry isolate caches invalidated automatically whenever the raw secret string changes. */
let cachedOperatorPassword = '';
let cachedOperatorDigest = '';
let cachedAppTokensRaw = '';
/** @type {Array<[string, Scope]>} */
let cachedAppTokens = [];

/**
 * @param {string} value
 * @returns {Promise<string>} Lowercase hex SHA-256.
 */
export async function sha256Hex(value) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Compares digests, not secrets, and without an early return on the first
 * differing character.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function digestsMatch(a, b) {
	if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
	let difference = 0;
	for (let index = 0; index < a.length; index++) {
		difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
	}
	return difference === 0;
}

/**
 * `Authorization: Bearer <token>`. The header is the only transport: a token in
 * the query string is recorded in browser history, proxies and request logs.
 * @param {Request} request
 * @returns {string}
 */
export function presentedToken(request) {
	const header = request.headers.get('Authorization') || '';
	if (header.startsWith('Bearer ')) return header.slice(7).trim();
	return '';
}

/**
 * Normalize one configured scope prefix (strip leading slashes so `"/heard/"`
 * matches `"heard/a.js"` just like `"heard/"`).
 * @param {unknown} value
 * @returns {string|null}
 */
function normalizeScopePrefix(value) {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	if (trimmed === ALL_PREFIXES) return ALL_PREFIXES;
	const cleaned = trimmed.replace(/^\/+/, '').replace(/\\/g, '/');
	return cleaned || null;
}

/**
 * @param {unknown} entry
 * @returns {Scope|null}
 */
export function normalizeScope(entry) {
	if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
	const record = /** @type {Record<string, unknown>} */ (entry);
	const app = typeof record.app === 'string' && record.app ? record.app : null;
	const prefixes = Array.isArray(record.prefixes)
		? /** @type {string[]} */ (record.prefixes.map(normalizeScopePrefix).filter(Boolean))
		: [];
	const ops = Array.isArray(record.ops)
		? /** @type {string[]} */ (record.ops.filter((value) => typeof value === 'string' && OBJECT_OPS.includes(value)))
		: [];
	if (!app || !prefixes.length || !ops.length) return null;
	return { app, prefixes, ops };
}

/**
 * @param {string|undefined} raw
 * @returns {Array<[string, Scope]>}
 */
export function parseAppTokens(raw) {
	if (!raw) return [];
	if (raw === cachedAppTokensRaw) return cachedAppTokens;

	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		console.error('APP_TOKENS is not valid JSON; no app tokens are active');
		return [];
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		console.error('APP_TOKENS must be a JSON object keyed by sha256(token)');
		return [];
	}
	/** @type {Array<[string, Scope]>} */
	const entries = [];
	for (const [digest, entry] of Object.entries(parsed)) {
		const scope = normalizeScope(entry);
		if (!scope) {
			console.error('Ignoring malformed APP_TOKENS entry', { digest: `${digest.slice(0, 8)}…` });
			continue;
		}
		entries.push([digest.toLowerCase(), scope]);
	}
	cachedAppTokensRaw = raw;
	cachedAppTokens = entries;
	return entries;
}

/**
 * @param {string|undefined} password
 * @returns {Promise<string|null>}
 */
async function operatorDigestFor(password) {
	if (!password) return null;
	if (password === cachedOperatorPassword && cachedOperatorDigest) return cachedOperatorDigest;
	const digest = await sha256Hex(password);
	cachedOperatorPassword = password;
	cachedOperatorDigest = digest;
	return digest;
}

/**
 * Resolve a token to what it is allowed to do.
 * @param {Object} env
 * @param {string} token
 * @returns {Promise<Scope|null>} null when the token is missing or unknown.
 */
export async function scopeForToken(env, token) {
	if (!token) return null;
	// Independent digests: hash both at once instead of one after the other.
	const [digest, operatorDigest] = await Promise.all([sha256Hex(token), operatorDigestFor(env.UPLOAD_PASSWORD)]);

	if (operatorDigest && digestsMatch(digest, operatorDigest)) {
		return OPERATOR_SCOPE;
	}

	let match = null;
	for (const [candidate, scope] of parseAppTokens(env.APP_TOKENS)) {
		if (digestsMatch(digest, candidate)) match = scope;
	}
	if (match || !env.CDN_BUCKET) return match;

	// Panel-made tokens always carry the `dxd_` prefix. Skipping R2 for other
	// strings avoids an R2 read on every random or mistyped bearer token.
	if (!token.startsWith('dxd_')) return null;

	// Panel-made tokens. The digest is the object name, so this is one lookup.
	try {
		const stored = await env.CDN_BUCKET.get(`${TOKENS_KEY_PREFIX}${digest}.json`);
		return stored ? normalizeScope(await stored.json()) : null;
	} catch (error) {
		console.error('Stored token lookup failed', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/**
 * @param {Request} request
 * @param {URL} _url Unused; kept so call sites need not change.
 * @param {Object} env
 * @returns {Promise<Scope|null>}
 */
export async function resolveScope(request, _url, env) {
	return scopeForToken(env, presentedToken(request));
}

/**
 * Prefixes are path-segment boundaries: `heard` grants `heard/a.js` but not
 * `heard-staging/a.js`. An exact key is a valid single-object prefix.
 * @param {string} key
 * @param {string} prefix
 * @returns {boolean}
 */
export function keyInPrefix(key, prefix) {
	if (prefix === ALL_PREFIXES) return true;
	const cleanKey = String(key || '').replace(/^\/+/, '');
	const cleanPrefix = String(prefix || '').replace(/^\/+/, '');
	if (!cleanKey || !cleanPrefix) return false;
	if (cleanKey === cleanPrefix) return true;
	return cleanKey.startsWith(cleanPrefix.endsWith('/') ? cleanPrefix : `${cleanPrefix}/`);
}

/**
 * @param {Scope|null|undefined} scope
 * @param {'put'|'get'|'list'|'delete'} op
 * @param {string} key Object key, or the prefix being listed.
 * @returns {boolean}
 */
export function scopeAllows(scope, op, key) {
	if (!scope || !Array.isArray(scope.ops) || !Array.isArray(scope.prefixes)) return false;
	if (!scope.ops.includes(op)) return false;
	return scope.prefixes.some((prefix) => keyInPrefix(key, prefix));
}
