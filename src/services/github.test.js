import { afterEach, describe, expect, test, vi } from 'vitest';
import { fetchGithub, getFileFromGitHub, isAllowedGithubHost, isAllowedGithubRepo, isValidGithubProxyTarget } from './github.js';

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('isAllowedGithubHost', () => {
	test('allows GitHub and GitHubusercontent hosts', () => {
		expect(isAllowedGithubHost('github.com')).toBe(true);
		expect(isAllowedGithubHost('api.github.com')).toBe(true);
		expect(isAllowedGithubHost('raw.githubusercontent.com')).toBe(true);
		expect(isAllowedGithubHost('objects.githubusercontent.com')).toBe(true);
		expect(isAllowedGithubHost('evil.com')).toBe(false);
		expect(isAllowedGithubHost('notgithub.com')).toBe(false);
	});
});

describe('fetchGithub', () => {
	test('re-attaches Authorization on a GitHubusercontent redirect', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(null, {
					status: 302,
					headers: { Location: 'https://raw.githubusercontent.com/owner/repo/main/file.js' },
				}),
			)
			.mockResolvedValueOnce(new Response('ok', { status: 200 }));

		vi.stubGlobal('fetch', fetchMock);

		const response = await fetchGithub('https://github.com/owner/repo/raw/main/file.js', { GITHUB_TOKEN: 'secret' });
		expect(await response.text()).toBe('ok');
		expect(fetchMock).toHaveBeenCalledTimes(2);

		const first = fetchMock.mock.calls[0];
		const second = fetchMock.mock.calls[1];
		expect(first[1].redirect).toBe('manual');
		expect(first[1].headers.Authorization).toBe('token secret');
		expect(second[0]).toBe('https://raw.githubusercontent.com/owner/repo/main/file.js');
		expect(second[1].headers.Authorization).toBe('token secret');
	});

	test('refuses redirects off GitHub', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(null, {
					status: 302,
					headers: { Location: 'https://evil.example/steal' },
				}),
			),
		);

		await expect(fetchGithub('https://api.github.com/repos/a/b', { GITHUB_TOKEN: 'secret' })).rejects.toThrow(
			/Blocked GitHub redirect/,
		);
	});

	test('refuses HTTP redirects even to GitHub hosts', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn().mockResolvedValue(
				new Response(null, {
					status: 302,
					headers: { Location: 'http://raw.githubusercontent.com/owner/repo/main/file.js' },
				}),
			),
		);

		await expect(fetchGithub('https://api.github.com/repos/a/b', { GITHUB_TOKEN: 'secret' })).rejects.toThrow(
			/Blocked GitHub redirect/,
		);
	});

	test('omits Authorization header when GITHUB_TOKEN is unset', async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);

		await fetchGithub('https://raw.githubusercontent.com/owner/repo/main/file.js', {});
		expect(fetchMock.mock.calls[0][1].headers.Authorization).toBeUndefined();
	});
});

describe('owner fallback', () => {
	/** Answers for the URLs given and 404s everything else, recording each request's token. */
	function stubGithub(files) {
		const requests = [];
		vi.stubGlobal('fetch', async (url, init) => {
			requests.push([url, init.headers.Authorization]);
			return url in files ? new Response(files[url]) : new Response('404: Not Found', { status: 404 });
		});
		return requests;
	}
	const raw = (owner, repo) => `https://raw.githubusercontent.com/${owner}/${repo}/v1.0/a.js`;
	const env = { GITHUB_TOKEN: 'secret' };

	test('serves the default owner first', async () => {
		const requests = stubGithub({ [raw('austin-thesing', 'one')]: 'mine', [raw('designxdevelop', 'one')]: 'org' });
		expect(await getFileFromGitHub('one', 'v1.0', 'a.js', env)).toBe('mine');
		expect(requests).toEqual([[raw('austin-thesing', 'one'), undefined]]);
	});

	test('falls back to the organization', async () => {
		const requests = stubGithub({ [raw('designxdevelop', 'two')]: 'org' });
		expect(await getFileFromGitHub('two', 'v1.0', 'a.js', env)).toBe('org');
		expect(requests).toEqual([
			[raw('austin-thesing', 'two'), undefined],
			[raw('designxdevelop', 'two'), undefined],
		]);
	});

	test('resolves latest from the organization', async () => {
		stubGithub({
			'https://api.github.com/repos/designxdevelop/three/releases/latest': '{"tag_name":"v1.0"}',
			[raw('designxdevelop', 'three')]: 'org',
		});
		expect(await getFileFromGitHub('three', 'latest', 'a.js', env)).toBe('org');
	});

	test('uses the token to look up a private repo, but never to read its files', async () => {
		const sha = 'a'.repeat(40);
		const requests = [];
		// GitHub's behavior for a private repo: everything 404s without the token.
		vi.stubGlobal('fetch', async (url, init) => {
			const token = init.headers.Authorization;
			requests.push([new URL(url).hostname, token]);
			if (!token) return new Response('404: Not Found', { status: 404 });
			return new Response(url.includes('/commits/') ? JSON.stringify({ sha }) : '{"tag_name":"v1.0"}');
		});

		for (const version of [sha, 'v1.0', 'latest']) {
			await expect(getFileFromGitHub('private', version, 'a.js', env)).rejects.toThrow('(404)');
		}
		const fileRequests = requests.filter(([host]) => host === 'raw.githubusercontent.com');
		expect(fileRequests).toHaveLength(6);
		expect(fileRequests.every(([, token]) => token === undefined)).toBe(true);
		expect(requests).toContainEqual(['api.github.com', 'token secret']);
	});

	test('fails when neither owner has it, and does not fall back on an outage', async () => {
		stubGithub({});
		await expect(getFileFromGitHub('four', 'v1.0', 'a.js', env)).rejects.toThrow('(404)');

		const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 503 }));
		vi.stubGlobal('fetch', fetchMock);
		await expect(getFileFromGitHub('four', 'v1.0', 'a.js', env)).rejects.toThrow('(503)');
		expect(fetchMock).toHaveBeenCalledOnce();
	});
});

describe('GitHub proxy allowlist & validation', () => {
	test('enforces GITHUB_ALLOWED_REPOS when configured', () => {
		expect(isAllowedGithubRepo('public-lib', { GITHUB_ALLOWED_REPOS: 'public-lib, other-lib' })).toBe(true);
		expect(isAllowedGithubRepo('private-secrets', { GITHUB_ALLOWED_REPOS: 'public-lib, other-lib' })).toBe(false);
		expect(isAllowedGithubRepo('anything', {})).toBe(true);
	});

	test('rejects traversal and malformed segments', () => {
		expect(isValidGithubProxyTarget('my-repo', 'v1.0.0', 'dist/app.js')).toBe(true);
		expect(isValidGithubProxyTarget('..', 'v1.0.0', 'dist/app.js')).toBe(false);
		expect(isValidGithubProxyTarget('my-repo', '../main', 'dist/app.js')).toBe(false);
		expect(isValidGithubProxyTarget('my-repo', 'v1.0.0', '../secret.env')).toBe(false);
	});
});
