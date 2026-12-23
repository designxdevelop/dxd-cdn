import { afterEach, describe, expect, test, vi } from 'vitest';
import { fetchGithub, isAllowedGithubHost, isAllowedGithubRepo, isValidGithubProxyTarget } from './github.js';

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

	test.each([401, 403, 404])('retries a %i without the token, for public repos the token cannot see', async (status) => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const fetchMock = vi
			.fn()
			.mockImplementation(async (_url, init) =>
				init.headers.Authorization ? new Response('refused', { status }) : new Response('ok'),
			);
		vi.stubGlobal('fetch', fetchMock);

		const response = await fetchGithub('https://raw.githubusercontent.com/owner/new-repo/main/file.js', { GITHUB_TOKEN: 'secret' });
		expect(await response.text()).toBe('ok');
		expect(fetchMock.mock.calls.map(([, init]) => init.headers.Authorization)).toEqual(['token secret', undefined]);
	});

	test('returns the 404 when the file is missing, after one retry at most', async () => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 404 }));
		vi.stubGlobal('fetch', fetchMock);

		expect((await fetchGithub('https://raw.githubusercontent.com/o/r/main/no.js', { GITHUB_TOKEN: 'secret' })).status).toBe(404);
		expect(fetchMock).toHaveBeenCalledTimes(2);

		fetchMock.mockClear();
		expect((await fetchGithub('https://raw.githubusercontent.com/o/r/main/no.js', {})).status).toBe(404);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test('does not retry a GitHub outage', async () => {
		const fetchMock = vi.fn().mockImplementation(async () => new Response(null, { status: 503 }));
		vi.stubGlobal('fetch', fetchMock);

		expect((await fetchGithub('https://api.github.com/repos/o/r', { GITHUB_TOKEN: 'secret' })).status).toBe(503);
		expect(fetchMock).toHaveBeenCalledTimes(1);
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
