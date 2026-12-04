import { SELF, env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { IMMUTABLE_CACHE_CONTROL, MUTABLE_CACHE_CONTROL } from './config/constants.js';

async function put(key, body, cacheControl = MUTABLE_CACHE_CONTROL, contentType = 'application/javascript; charset=utf-8') {
	await env.CDN_BUCKET.put(key, body, { httpMetadata: { contentType, cacheControl } });
}

async function emptyBucket() {
	let cursor;
	do {
		const page = await env.CDN_BUCKET.list({ cursor });
		for (const object of page.objects) {
			await env.CDN_BUCKET.delete(object.key);
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
}

beforeEach(emptyBucket);
afterEach(emptyBucket);

describe('version-shaped object keys', () => {
	test('a key whose second segment looks like a version is served from R2 with its stored policy', async () => {
		await put('myapp/v1.2.3/bundle.js', 'first');

		const first = await SELF.fetch('https://cdn.designxdevelop.com/myapp/v1.2.3/bundle.js');
		expect(first.status).toBe(200);
		expect(await first.text()).toBe('first');
		expect(first.headers.get('Cache-Control')).toBe(MUTABLE_CACHE_CONTROL);
		expect(first.headers.get('CDN-Cache-Control')).toBe(MUTABLE_CACHE_CONTROL);
	});

	test('republishing a version-shaped key serves the new bytes immediately', async () => {
		await put('myapp/v1.2.3/bundle.js', 'first');
		await SELF.fetch('https://cdn.designxdevelop.com/myapp/v1.2.3/bundle.js');

		await put('myapp/v1.2.3/bundle.js', 'second');
		const republished = await SELF.fetch('https://cdn.designxdevelop.com/myapp/v1.2.3/bundle.js');

		expect(await republished.text()).toBe('second');
	});

	test('commit-hash and latest shaped segments are object keys too', async () => {
		await put('myapp/a1b2c3d/bundle.js', 'hash');
		await put('myapp/latest/bundle.js', 'latest');

		const hashed = await SELF.fetch('https://cdn.designxdevelop.com/myapp/a1b2c3d/bundle.js');
		const latest = await SELF.fetch('https://cdn.designxdevelop.com/myapp/latest/bundle.js');

		expect(await hashed.text()).toBe('hash');
		expect(await latest.text()).toBe('latest');
		expect(hashed.headers.get('Cache-Control')).toBe(MUTABLE_CACHE_CONTROL);
		expect(latest.headers.get('Cache-Control')).toBe(MUTABLE_CACHE_CONTROL);
	});

	test('an immutable snapshot under a version-shaped prefix keeps its own policy', async () => {
		await put('myapp/v1.2.3/bundle.abc123.js', 'snapshot', IMMUTABLE_CACHE_CONTROL);

		const response = await SELF.fetch('https://cdn.designxdevelop.com/myapp/v1.2.3/bundle.abc123.js');
		expect(response.headers.get('Cache-Control')).toBe(IMMUTABLE_CACHE_CONTROL);
	});
});

describe('public object serving', () => {
	test('serves ETag and answers If-None-Match with 304', async () => {
		await put('acme/site/prod/config.json', '{"a":1}', MUTABLE_CACHE_CONTROL, 'application/json; charset=utf-8');

		const first = await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/config.json');
		const etag = first.headers.get('ETag');
		expect(etag).toBeTruthy();

		const second = await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/config.json', {
			headers: { 'If-None-Match': etag },
		});
		expect(second.status).toBe(304);
	});

	test('tags the response with the client prefix and the individual key', async () => {
		await put('acme/site/prod/config.json', '{}');
		const response = await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/config.json');
		expect(response.headers.get('Cache-Tag')).toBe('dxd-cdn:acme,dxd-cdn-key:acme%2Fsite%2Fprod%2Fconfig.json');
	});

	test('live objects get no edge copy at LIVE_EDGE_MAX_AGE = 0', async () => {
		await put('acme/site/prod/config.json', '{}');
		const response = await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/config.json');
		expect(response.headers.get('Cache-Control')).toBe(MUTABLE_CACHE_CONTROL);
		expect(response.headers.get('CDN-Cache-Control')).toBe(MUTABLE_CACHE_CONTROL);
	});

	test('raising LIVE_EDGE_MAX_AGE gives Cloudflare a copy but never the browser', async () => {
		await put('acme/site/prod/config.json', '{}');
		env.LIVE_EDGE_MAX_AGE = 3600;
		try {
			const response = await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/config.json');
			expect(response.headers.get('Cache-Control')).toBe(MUTABLE_CACHE_CONTROL);
			expect(response.headers.get('CDN-Cache-Control')).toBe('public, max-age=3600');
			expect(response.headers.get('Cloudflare-CDN-Cache-Control')).toBe('public, max-age=3600');
		} finally {
			delete env.LIVE_EDGE_MAX_AGE;
		}
	});

	test('an immutable snapshot is unaffected by LIVE_EDGE_MAX_AGE', async () => {
		await put('acme/site/prod/app.abc123.js', 'snap', IMMUTABLE_CACHE_CONTROL);
		env.LIVE_EDGE_MAX_AGE = 3600;
		try {
			const response = await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/app.abc123.js');
			expect(response.headers.get('Cache-Control')).toBe(IMMUTABLE_CACHE_CONTROL);
			expect(response.headers.get('CDN-Cache-Control')).toBe(IMMUTABLE_CACHE_CONTROL);
		} finally {
			delete env.LIVE_EDGE_MAX_AGE;
		}
	});

	test('a missing object is a 404 that cannot be cached over a later upload', async () => {
		const response = await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/nope.json');
		expect(response.status).toBe(404);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
	});

	test('HEAD is allowed', async () => {
		await put('acme/site/prod/config.json', '{}');
		const response = await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/config.json', { method: 'HEAD' });
		expect(response.status).toBe(200);
		expect(await response.text()).toBe('');
	});

	test('write methods on a public object path are rejected, not answered with the body', async () => {
		await put('acme/site/prod/config.json', '{}');

		for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
			const response = await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/config.json', { method });
			expect(response.status, method).toBe(405);
			expect(response.headers.get('Allow'), method).toBe('GET, HEAD');
			expect(response.headers.get('Cache-Control'), method).toBe('no-store');
		}

		expect(await env.CDN_BUCKET.head('acme/site/prod/config.json')).not.toBeNull();
	});
});

describe('request analytics', () => {
	// The legacy R2 counter write runs in ctx.waitUntil when R2_ANALYTICS_COUNTERS='true'.
	async function settledCount(key) {
		for (let attempt = 0; attempt < 50; attempt++) {
			const stats = await env.CDN_BUCKET.get(`_cdn/analytics/${key}.json`);
			if (stats) return JSON.parse(await stats.text());
			await scheduler.wait(10);
		}
		return null;
	}

	afterEach(() => {
		delete env.R2_ANALYTICS_COUNTERS;
		vi.restoreAllMocks();
	});

	test('public GET records to Workers Analytics Engine without writing an R2 counter by default', async () => {
		await put('acme/site/prod/wae.js', 'hello');
		const writeSpy = vi.spyOn(env.CDN_ANALYTICS, 'writeDataPoint');

		const res = await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/wae.js');
		expect(res.status).toBe(200);
		expect(writeSpy).toHaveBeenCalledTimes(1);
		expect(writeSpy).toHaveBeenCalledWith({
			indexes: ['acme'],
			blobs: ['acme/site/prod/wae.js', 'acme', 'site', 'prod', 'r2', 'GET'],
			doubles: [1, 5, 200, 0],
		});

		await scheduler.wait(50);
		expect(await env.CDN_BUCKET.head('_cdn/analytics/acme/site/prod/wae.js.json')).toBeNull();
	});

	test('HEAD and same-origin admin previews do not record analytics', async () => {
		await put('acme/site/prod/thumb.png', 'x');
		const writeSpy = vi.spyOn(env.CDN_ANALYTICS, 'writeDataPoint');

		expect((await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/thumb.png', { method: 'HEAD' })).status).toBe(200);
		expect(
			(await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/thumb.png', { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status,
		).toBe(200);
		expect(writeSpy).not.toHaveBeenCalled();

		await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/thumb.png', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
		expect(writeSpy).toHaveBeenCalledTimes(1);
	});

	test('legacy R2 counters work when R2_ANALYTICS_COUNTERS is enabled and carry forward old counters', async () => {
		env.R2_ANALYTICS_COUNTERS = 'true';
		await put('acme/site/prod/legacy.js', 'x');
		await env.CDN_BUCKET.put(
			'analytics/acme/site/prod/legacy.js.json',
			JSON.stringify({ requestCount: 41, firstServed: '2026-01-01T00:00:00.000Z', lastServed: '2026-01-01T00:00:00.000Z' }),
		);

		await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/legacy.js');

		const stats = await settledCount('acme/site/prod/legacy.js');
		expect(stats.requestCount).toBe(42);
		expect(stats.firstServed).toBe('2026-01-01T00:00:00.000Z');

		const response = await SELF.fetch('https://cdn.designxdevelop.com/api/file-stats?file=acme/site/prod/legacy.js', {
			headers: { Authorization: `Bearer ${env.UPLOAD_PASSWORD}` },
		});
		expect((await response.json()).requestCount).toBe(42);
	});

	test('a 304 revalidation is not counted as a fresh serve', async () => {
		await put('acme/site/prod/counted.js', 'x');
		const writeSpy = vi.spyOn(env.CDN_ANALYTICS, 'writeDataPoint');
		const first = await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/counted.js');
		expect(writeSpy).toHaveBeenCalledTimes(1);

		const revalidated = await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/counted.js', {
			headers: { 'If-None-Match': first.headers.get('ETag') },
		});
		expect(revalidated.status).toBe(304);
		expect(writeSpy).toHaveBeenCalledTimes(1);
	});
});

describe('security hardening on public paths', () => {
	test('percent-encoded reserved paths cannot bypass isReservedKey to read _cdn/', async () => {
		await env.CDN_BUCKET.put('_cdn/tokens/deadbeef.json', '{"app":"secret"}');
		await env.CDN_BUCKET.put('_cdn/activity/00001', '');
		await env.CDN_BUCKET.put('_cdn/versions/acme/a.js?00001-abcdef01', 'old-secret');
		await env.CDN_BUCKET.put('_cdn/analytics/acme/a.js.json', '{"requestCount":9}');

		for (const attack of [
			'/%5fcdn/tokens/deadbeef.json',
			'/_cd%6e/tokens/deadbeef.json',
			'/%5fcdn/activity/00001',
			'/%5fcdn/versions/acme/a.js%3f00001-abcdef01',
			'/%5fcdn/analytics/acme/a.js.json',
			'/%61nalytics/acme/a.js.json',
		]) {
			expect((await SELF.fetch(`https://cdn.designxdevelop.com${attack}`)).status, attack).toBe(404);
		}
	});

	test('/gh/ prefix cannot read reserved _cdn/ or analytics/ objects from R2', async () => {
		await env.CDN_BUCKET.put('_cdn/tokens/deadbeef.json', '{"app":"secret"}');
		await env.CDN_BUCKET.put('_cdn/activity/00001', 'secret');
		await env.CDN_BUCKET.put('_cdn/analytics/acme/a.js.json', '{"requestCount":9}');
		await env.CDN_BUCKET.put('analytics/acme/a.js.json', '{"requestCount":9}');

		for (const attack of [
			'/gh/_cdn/tokens/deadbeef.json',
			'/gh/_cdn/activity/00001',
			'/gh/_cdn/analytics/acme/a.js.json',
			'/gh/analytics/acme/a.js.json',
		]) {
			expect((await SELF.fetch(`https://cdn.designxdevelop.com${attack}`)).status, attack).toBe(404);
		}
	});

	test('SVG responses carry nosniff and a sandbox CSP', async () => {
		await put('acme/site/prod/logo.svg', '<svg><script>alert(1)</script></svg>', MUTABLE_CACHE_CONTROL, 'image/svg+xml');
		const response = await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/logo.svg');
		expect(response.status).toBe(200);
		expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
		expect(response.headers.get('Content-Security-Policy')).toContain('sandbox');
	});

	test('stored explicit Content-Type is respected over extension defaults', async () => {
		await put('acme/site/prod/schema.json', '{}', MUTABLE_CACHE_CONTROL, 'application/ld+json; charset=utf-8');
		const response = await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/schema.json');
		expect(response.headers.get('Content-Type')).toBe('application/ld+json; charset=utf-8');
	});

	test('?download=true safely encodes quotes and non-ASCII filenames', async () => {
		await put('acme/site/prod/café "final".pdf', 'pdf-bytes', MUTABLE_CACHE_CONTROL, 'application/pdf');
		const response = await SELF.fetch(
			`https://cdn.designxdevelop.com/acme/site/prod/${encodeURIComponent('café "final".pdf')}?download=true`,
		);
		expect(response.status).toBe(200);
		const disposition = response.headers.get('Content-Disposition');
		expect(disposition).toContain('attachment; filename="caf_ _final_.pdf"');
		expect(disposition).toContain("filename*=UTF-8''");
	});

	test('wrong HTTP methods on /api/* return 405 with Allow, and unknown /api/* return JSON 404', async () => {
		const wrongMethod = await SELF.fetch('https://cdn.designxdevelop.com/api/delete-file?file=a/b.js', { method: 'GET' });
		expect(wrongMethod.status).toBe(405);
		expect(wrongMethod.headers.get('Allow')).toBe('DELETE');

		const unknownApi = await SELF.fetch('https://cdn.designxdevelop.com/api/does-not-exist');
		expect(unknownApi.status).toBe(404);
		expect(await unknownApi.json()).toEqual({ error: 'Not found' });
	});
});

describe('the platform key space is not tenant territory', () => {
	test('the public path will not serve a reserved key', async () => {
		await env.CDN_BUCKET.put('_cdn/analytics/acme/a.js.json', '{"requestCount":999999}');
		await env.CDN_BUCKET.put('analytics/acme/a.js.json', '{"requestCount":999999}');

		expect((await SELF.fetch('https://cdn.designxdevelop.com/_cdn/analytics/acme/a.js.json')).status).toBe(404);
		expect((await SELF.fetch('https://cdn.designxdevelop.com/analytics/acme/a.js.json')).status).toBe(404);
	});

	test('a reserved key cannot be written through the Objects API', async () => {
		for (const key of [
			'_cdn/analytics/acme/a.js.json',
			'analytics/acme/a.js.json',
			'api/objects',
			'admin/index.html',
			'gh/repo/v1/a.js',
			'admin',
			'api',
			'_cdn',
			'convert',
			'speed-test',
		]) {
			const response = await SELF.fetch('https://cdn.designxdevelop.com/api/objects', {
				method: 'PUT',
				headers: { Authorization: `Bearer ${env.UPLOAD_PASSWORD}`, 'X-DXD-Object-Key': key },
				body: '{"requestCount":999999}',
			});
			expect(response.status, key).toBe(400);
			expect(await env.CDN_BUCKET.head(key), key).toBeNull();
		}
	});

	test('reserved keys are hidden from the operator listing', async () => {
		await put('acme/site/prod/a.js', 'x');
		await env.CDN_BUCKET.put('_cdn/analytics/acme/site/prod/a.js.json', '{}');

		const response = await SELF.fetch('https://cdn.designxdevelop.com/api/files', {
			headers: { Authorization: `Bearer ${env.UPLOAD_PASSWORD}` },
		});
		const body = await response.json();
		expect(body.files).toEqual(['acme/site/prod/a.js']);
	});
});

describe('the retired password pages', () => {
	test.each(['/browse', '/upload'])('GET %s redirects to the admin panel', async (path) => {
		const response = await SELF.fetch(`https://cdn.designxdevelop.com${path}`, { redirect: 'manual' });
		expect(response.status).toBe(302);
		expect(response.headers.get('Location')).toBe('https://cdn-admin.designxdevelop.com/admin');
		expect(response.headers.get('Cache-Control')).toBe('private, no-store');
	});

	test('the old upload form post no longer stores anything, even with the operator password', async () => {
		const form = new FormData();
		form.set('password', env.UPLOAD_PASSWORD);
		form.set('path', 'acme/site/prod');
		form.set('file', new File(['hello'], 'notes.txt', { type: 'text/plain' }));
		const response = await SELF.fetch('https://cdn.designxdevelop.com/upload', { method: 'POST', body: form });

		expect(response.status).toBe(410);
		expect(await env.CDN_BUCKET.head('acme/site/prod/notes.txt')).toBeNull();
	});

	test('the operator password in the URL opens nothing', async () => {
		const password = encodeURIComponent(env.UPLOAD_PASSWORD);
		const browse = await SELF.fetch(`https://cdn.designxdevelop.com/browse?password=${password}`, { redirect: 'manual' });
		expect(browse.status).toBe(302);
		expect(await browse.text()).not.toContain(env.UPLOAD_PASSWORD);

		expect((await SELF.fetch(`https://cdn.designxdevelop.com/api/files?password=${password}`)).status).toBe(401);
		expect((await SELF.fetch(`https://cdn.designxdevelop.com/api/objects/list?password=${password}`)).status).toBe(401);
	});
});

describe('operator route delete', () => {
	test('/api/delete-file removes the object and its counters', async () => {
		await put('acme/site/prod/gone.js', 'x');
		await env.CDN_BUCKET.put('_cdn/analytics/acme/site/prod/gone.js.json', '{"requestCount":3}');

		const response = await SELF.fetch('https://cdn.designxdevelop.com/api/delete-file?file=acme/site/prod/gone.js', {
			method: 'DELETE',
			headers: { Authorization: `Bearer ${env.UPLOAD_PASSWORD}` },
		});

		expect(response.status).toBe(200);
		expect(await env.CDN_BUCKET.head('acme/site/prod/gone.js')).toBeNull();
		expect(await env.CDN_BUCKET.head('_cdn/analytics/acme/site/prod/gone.js.json')).toBeNull();
	});
});

describe('tool pages are never cached and use strict CSP without external CDN scripts', () => {
	test.each([
		['/convert', 'GET'],
		['/speed-test', 'GET'],
	])('%s says no-store and has a nonce CSP', async (path, method) => {
		const response = await SELF.fetch(`https://cdn.designxdevelop.com${path}`, { method });
		expect(response.status).toBe(200);
		expect(response.headers.get('Cache-Control')).toBe('private, no-store');
		expect(response.headers.get('Content-Security-Policy')).toMatch(/script-src 'nonce-[^']+'/);
		const body = await response.text();
		expect(body).not.toContain('cdn.tailwindcss.com');
		expect(body).not.toContain('{{NONCE}}');
	});
});

describe('GitHub proxy prefix', () => {
	test('/gh/ serves a matching R2 mirror as an immutable version snapshot', async () => {
		await put('my-project/v1.0.0/dist/script.js', 'mirrored');

		const response = await SELF.fetch('https://cdn.designxdevelop.com/gh/my-project/v1.0.0/dist/script.js');
		expect(response.status).toBe(200);
		expect(await response.text()).toBe('mirrored');
		expect(response.headers.get('Cache-Control')).toBe(IMMUTABLE_CACHE_CONTROL);
	});

	test('/gh/ without repo/version/file is a 400', async () => {
		const response = await SELF.fetch('https://cdn.designxdevelop.com/gh/my-project/v1.0.0');
		expect(response.status).toBe(400);
	});

	test('a legacy version-shaped path redirects to /gh/ only when R2 has no such object', async () => {
		const response = await SELF.fetch('https://cdn.designxdevelop.com/my-project/v1.0.0/dist/script.js', {
			redirect: 'manual',
		});
		expect(response.status).toBe(301);
		expect(response.headers.get('Location')).toBe('https://cdn.designxdevelop.com/gh/my-project/v1.0.0/dist/script.js');
		expect(response.headers.get('Cache-Control')).toBe('no-store');
	});

	test('a legacy redirect keeps the query string', async () => {
		const response = await SELF.fetch('https://cdn.designxdevelop.com/my-project/latest/dist/script.min.js?precache=1', {
			redirect: 'manual',
		});
		expect(response.headers.get('Location')).toBe('https://cdn.designxdevelop.com/gh/my-project/latest/dist/script.min.js?precache=1');
	});

	test('a miss that is not version-shaped stays a 404', async () => {
		const response = await SELF.fetch('https://cdn.designxdevelop.com/acme/site/prod/missing.js', { redirect: 'manual' });
		expect(response.status).toBe(404);
	});
});
