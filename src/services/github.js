import { DEFAULT_GITHUB_OWNER, GITHUB_CACHE_TTL, fileExtension } from '../config/constants.js';
import { minifyContent } from './minification.js';

const GITHUB_CACHE = new Map();
const MAX_GITHUB_CACHE_ENTRIES = 100;
const MAX_GITHUB_REDIRECTS = 5;
const GITHUB_FETCH_TIMEOUT_MS = 10_000;

const SAFE_REPO = /^[A-Za-z0-9._-]{1,100}$/;
const SAFE_VERSION = /^[A-Za-z0-9._/-]{1,120}$/;

/**
 * @param {string} hostname
 * @returns {boolean}
 */
export function isAllowedGithubHost(hostname) {
	if (!hostname) return false;
	const host = hostname.toLowerCase();
	return host === 'github.com' || host.endsWith('.github.com') || host === 'githubusercontent.com' || host.endsWith('.githubusercontent.com');
}

/**
 * Check optional `GITHUB_ALLOWED_REPOS` allowlist (comma-separated repo names).
 * Empty/unset keeps backwards compatibility; set it whenever `GITHUB_TOKEN` has private `repo` scope.
 * @param {string} repo
 * @param {Object} env
 * @returns {boolean}
 */
export function isAllowedGithubRepo(repo, env) {
	if (!SAFE_REPO.test(repo) || repo === '.' || repo === '..') return false;
	const configured = String(env?.GITHUB_ALLOWED_REPOS || '')
		.split(',')
		.map((entry) => entry.trim().toLowerCase())
		.filter(Boolean);
	if (!configured.length) return true;
	return configured.includes(repo.toLowerCase());
}

/**
 * Validate repo, version, and filePath segments before talking to R2 or GitHub.
 * @param {string} repo
 * @param {string} version
 * @param {string} filePath
 * @returns {boolean}
 */
export function isValidGithubProxyTarget(repo, version, filePath) {
	if (!SAFE_REPO.test(repo) || repo === '.' || repo === '..') return false;
	if (!SAFE_VERSION.test(version) || version.includes('..')) return false;
	if (!filePath || /[\x00-\x1f\x7f?#\\]/.test(filePath)) return false;
	const segments = filePath.split('/');
	if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return false;
	return true;
}

/**
 * Fetch from GitHub, with `GITHUB_TOKEN` when there is one. GitHub refuses any repo
 * the token cannot see, public ones included, so a refusal is tried once more
 * without it. That request can only reach public files.
 * @param {string} url
 * @param {Object} env
 * @returns {Promise<Response>}
 */
export async function fetchGithub(url, env) {
	const token = env?.GITHUB_TOKEN;
	const response = await followGithubRedirects(url, token);
	if (!token || response.status < 400 || response.status >= 500) return response;

	console.warn('GitHub refused GITHUB_TOKEN, retrying without it:', { url, status: response.status });
	await response.body?.cancel();
	return followGithubRedirects(url);
}

/**
 * Follow GitHub redirects without dropping Authorization on cross-origin hops.
 * @param {string} url
 * @param {string} [token]
 * @returns {Promise<Response>}
 */
async function followGithubRedirects(url, token) {
	/** @type {Record<string, string>} */
	const headers = {
		'User-Agent': 'DXD-CDN',
	};
	if (token) {
		headers.Authorization = `token ${token}`;
	}

	let current = url;
	try {
		for (let hop = 0; hop <= MAX_GITHUB_REDIRECTS; hop++) {
			const response = await fetch(current, {
				headers,
				redirect: 'manual',
				signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
			});
			if (response.status < 300 || response.status >= 400) {
				return response;
			}

			const location = response.headers.get('Location');
			if (!location) return response;

			const next = new URL(location, current);
			if (next.protocol !== 'https:' || !isAllowedGithubHost(next.hostname)) {
				throw new Error(`Blocked GitHub redirect to ${next.protocol}//${next.hostname}`);
			}
			current = next.toString();
		}

		throw new Error('Too many GitHub redirects');
	} catch (error) {
		console.error('GitHub fetch failed:', { url: current, error: error instanceof Error ? error.message : String(error) });
		throw error;
	}
}

export async function getCommit(repo, commit, env) {
	const response = await fetchGithub(
		`https://api.github.com/repos/${DEFAULT_GITHUB_OWNER}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(commit)}`,
		env,
	);

	if (!response.ok) {
		throw new Error('Invalid commit hash');
	}

	const data = await response.json();
	return {
		fullHash: data.sha,
		shortHash: commit,
	};
}

export async function getLatestRelease(repo, env) {
	const cacheKey = `${DEFAULT_GITHUB_OWNER}/${repo}`;
	const now = Date.now();

	if (GITHUB_CACHE.has(cacheKey)) {
		const cached = GITHUB_CACHE.get(cacheKey);
		if (now - cached.timestamp < GITHUB_CACHE_TTL) {
			return cached.data;
		}
		GITHUB_CACHE.delete(cacheKey);
	}

	const response = await fetchGithub(
		`https://api.github.com/repos/${DEFAULT_GITHUB_OWNER}/${encodeURIComponent(repo)}/releases/latest`,
		env,
	);

	if (!response.ok) {
		throw new Error('Failed to fetch release data from GitHub');
	}

	const data = await response.json();

	if (GITHUB_CACHE.size >= MAX_GITHUB_CACHE_ENTRIES) {
		const oldestKey = GITHUB_CACHE.keys().next().value;
		if (oldestKey) GITHUB_CACHE.delete(oldestKey);
	}
	GITHUB_CACHE.set(cacheKey, {
		timestamp: now,
		data,
	});

	return data;
}

export async function getFileFromGitHub(repo, version, filePath, env, shouldMinify = false) {
	let targetVersion = version;
	let isCommit = false;

	if (version === 'latest') {
		const release = await getLatestRelease(repo, env);
		targetVersion = release.tag_name;
	} else if (version.length >= 7) {
		try {
			const commit = await getCommit(repo, version, env);
			targetVersion = commit.fullHash;
			isCommit = true;
		} catch {
			targetVersion = version;
		}
	}

	if (!isCommit) {
		targetVersion = targetVersion.replace(/^v/, '');
	}

	const ref = isCommit ? targetVersion : `v${targetVersion}`;
	const rawUrl = `https://raw.githubusercontent.com/${DEFAULT_GITHUB_OWNER}/${encodeURIComponent(repo)}/${encodeURIComponent(ref)}/${filePath}`;

	const response = await fetchGithub(rawUrl, env);

	if (!response.ok) {
		throw new Error(`Failed to fetch file from GitHub (${response.status})`);
	}

	const content = await response.text();
	const extension = fileExtension(filePath);

	return shouldMinify ? await minifyContent(content, extension) : content;
}
