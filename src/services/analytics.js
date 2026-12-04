/**
 * Request analytics backed by Cloudflare Workers Analytics Engine (`CDN_ANALYTICS`),
 * with read-compatibility for historical R2 counters under `_cdn/analytics/` and `analytics/`.
 *
 * Writing to Workers Analytics Engine is non-blocking, synchronous, atomic, and
 * incurs zero R2 Class A write cost. Legacy R2 counter writes only run when
 * `R2_ANALYTICS_COUNTERS === 'true'` or when no `CDN_ANALYTICS` binding exists.
 */

import { getFileStats, parseFilePath, trackFileRequest } from '../utils/files.js';

const DATASET = 'dxd_cdn_requests';
const SQL_TIMEOUT_MS = 8000;

/**
 * Record a public asset serve. Never throws or delays the response.
 * @param {Object} env
 * @param {ExecutionContext} ctx
 * @param {{ key: string, status?: number, bytes?: number, method?: string, ranged?: boolean, source?: 'r2'|'github' }} event
 */
export function recordServe(env, ctx, event) {
	const hasEngine = Boolean(env?.CDN_ANALYTICS && typeof env.CDN_ANALYTICS.writeDataPoint === 'function');

	if (hasEngine) {
		try {
			const parsed = parseFilePath(event.key);
			const client = (parsed?.client || event.key.split('/')[0] || 'root').slice(0, 96);
			env.CDN_ANALYTICS.writeDataPoint({
				indexes: [client],
				blobs: [
					event.key,
					client,
					parsed?.project || '',
					parsed?.env || '',
					event.source || 'r2',
					event.method || 'GET',
				],
				doubles: [1, Number(event.bytes) || 0, Number(event.status) || 200, event.ranged ? 1 : 0],
			});
		} catch (error) {
			console.error('Analytics Engine write failed:', { key: event.key, error: error instanceof Error ? error.message : String(error) });
		}
	}

	const writeLegacyR2 = env?.R2_ANALYTICS_COUNTERS === 'true' || !hasEngine;
	if (writeLegacyR2 && env?.CDN_BUCKET && ctx && typeof ctx.waitUntil === 'function') {
		ctx.waitUntil(trackFileRequest(env.CDN_BUCKET, event.key));
	}
}

/**
 * @param {Object} env
 * @returns {{ accountId: string, token: string } | null}
 */
export function analyticsSqlConfig(env) {
	const accountId = String(env?.CF_ACCOUNT_ID || '')
		.trim()
		.toLowerCase();
	const token = String(env?.CF_ANALYTICS_TOKEN || '').trim();
	if (!/^[0-9a-f]{32}$/.test(accountId) || !token) return null;
	return { accountId, token };
}

/**
 * Escape a string for a single-quoted ClickHouse/WAE SQL literal.
 * @param {string} value
 * @returns {string}
 */
function sqlString(value) {
	return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/**
 * Execute a read-only SQL query against Cloudflare Workers Analytics Engine.
 * @param {Object} env
 * @param {string} query
 * @returns {Promise<Array<Record<string, any>> | null>}
 */
export async function queryAnalyticsEngine(env, query) {
	const config = analyticsSqlConfig(env);
	if (!config) return null;

	try {
		const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${config.accountId}/analytics_engine/sql`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${config.token}`,
				'Content-Type': 'text/plain; charset=utf-8',
			},
			body: query,
			signal: AbortSignal.timeout(SQL_TIMEOUT_MS),
		});
		if (!response.ok) return null;
		const payload = await response.json();
		return Array.isArray(payload?.data) ? payload.data : null;
	} catch (error) {
		console.error('Analytics Engine SQL query failed:', { error: error instanceof Error ? error.message : String(error) });
		return null;
	}
}

/**
 * Return combined stats for a single key: Workers Analytics Engine (when SQL is
 * configured) merged with any historical R2 counter.
 * @param {Object} env
 * @param {string} key
 * @returns {Promise<{ requestCount: number, firstServed: string|null, lastServed: string|null }>}
 */
export async function getCombinedFileStats(env, key) {
	const [r2Stats, rows] = await Promise.all([
		getFileStats(env.CDN_BUCKET, key),
		queryAnalyticsEngine(
			env,
			`SELECT SUM(_sample_interval * double1) AS requestCount, MIN(timestamp) AS firstServed, MAX(timestamp) AS lastServed FROM ${DATASET} WHERE blob1 = ${sqlString(key)}`,
		),
	]);

	const row = rows?.[0];
	const engineCount = row ? Math.round(Number(row.requestCount) || 0) : 0;
	if (!engineCount) return r2Stats;

	const engineFirst = row?.firstServed ? new Date(row.firstServed).toISOString() : null;
	const engineLast = row?.lastServed ? new Date(row.lastServed).toISOString() : null;

	const firstCandidates = [r2Stats.firstServed, engineFirst].filter(Boolean).sort();
	const lastCandidates = [r2Stats.lastServed, engineLast].filter(Boolean).sort();

	return {
		requestCount: (Number(r2Stats.requestCount) || 0) + engineCount,
		firstServed: firstCandidates[0] || null,
		lastServed: lastCandidates[lastCandidates.length - 1] || null,
	};
}
