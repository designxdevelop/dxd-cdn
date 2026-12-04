import { describe, expect, test, vi } from 'vitest';
import { handleMediaStream, handleMp4Stream, parseByteRange } from './streaming.js';

const object = {
	size: 100,
	httpEtag: '"abc"',
	uploaded: new Date('2026-01-01T00:00:00Z'),
	httpMetadata: { cacheControl: 'public, max-age=0, must-revalidate' },
};

const fakeCtx = { waitUntil: vi.fn() };

function envThatMustNotGet() {
	return {
		CDN_BUCKET: {
			get: async () => {
				throw new Error('R2 get should not run when preconditions fail or on HEAD');
			},
		},
		CDN_ANALYTICS: {
			writeDataPoint: vi.fn(),
		},
	};
}

describe('parseByteRange', () => {
	test('handles standard, open-ended, suffix, and clamped ranges', () => {
		expect(parseByteRange('bytes=0-10', 100)).toEqual({ ok: true, start: 0, end: 10 });
		expect(parseByteRange('bytes=10-', 100)).toEqual({ ok: true, start: 10, end: 99 });
		// Suffix range returns the LAST N bytes
		expect(parseByteRange('bytes=-20', 100)).toEqual({ ok: true, start: 80, end: 99 });
		expect(parseByteRange('bytes=-500', 100)).toEqual({ ok: true, start: 0, end: 99 });
		// RFC 9110: end >= size clamps to size - 1
		expect(parseByteRange('bytes=0-999999', 100)).toEqual({ ok: true, start: 0, end: 99 });
	});

	test('rejects malformed and unsatisfiable ranges', () => {
		expect(parseByteRange('bytes=-', 100)).toEqual({ ok: false, status: 400 });
		expect(parseByteRange('items=0-5', 100)).toEqual({ ok: false, status: 400 });
		expect(parseByteRange('bytes=100-120', 100)).toEqual({ ok: false, status: 416 });
		expect(parseByteRange('bytes=50-20', 100)).toEqual({ ok: false, status: 416 });
		expect(parseByteRange('bytes=-0', 100)).toEqual({ ok: false, status: 416 });
		expect(parseByteRange('bytes=0-0', 0)).toEqual({ ok: false, status: 416 });
	});
});

describe('handleMp4Stream preconditions & HEAD', () => {
	test('matching If-None-Match returns 304 even with Range', async () => {
		const request = new Request('https://cdn.designxdevelop.com/a.mp4', {
			headers: { Range: 'bytes=0-10', 'If-None-Match': '"abc"' },
		});
		const response = await handleMp4Stream(request, object, envThatMustNotGet(), fakeCtx, 'a.mp4');
		expect(response.status).toBe(304);
	});

	test('If-Modified-Since not modified returns 304', async () => {
		const request = new Request('https://cdn.designxdevelop.com/a.mp4', {
			headers: { 'If-Modified-Since': 'Fri, 02 Jan 2026 00:00:00 GMT' },
		});
		const response = await handleMp4Stream(request, object, envThatMustNotGet(), fakeCtx, 'a.mp4');
		expect(response.status).toBe(304);
	});

	test('If-Match mismatch returns 412 before Range', async () => {
		const request = new Request('https://cdn.designxdevelop.com/a.mp4', {
			headers: { Range: 'bytes=0-10', 'If-Match': '"other"' },
		});
		const response = await handleMp4Stream(request, object, envThatMustNotGet(), fakeCtx, 'a.mp4');
		expect(response.status).toBe(412);
	});

	test('HEAD does not download body or record analytics', async () => {
		const env = envThatMustNotGet();
		const request = new Request('https://cdn.designxdevelop.com/a.mp4', { method: 'HEAD' });
		const response = await handleMediaStream(request, object, env, fakeCtx, 'a.mp4', { forceDownload: true });
		expect(response.status).toBe(200);
		expect(response.headers.get('Content-Length')).toBe('100');
		expect(response.headers.get('Content-Disposition')).toContain('attachment; filename="a.mp4"');
		expect(env.CDN_ANALYTICS.writeDataPoint).not.toHaveBeenCalled();
	});

	test('range request only records analytics for start === 0 and non-same-origin', async () => {
		const env = {
			CDN_BUCKET: {
				get: vi.fn(async (_key, opts) => ({
					body: new Uint8Array(opts.range.length),
				})),
			},
			CDN_ANALYTICS: {
				writeDataPoint: vi.fn(),
			},
		};

		// Mid-stream chunk (start > 0) does not double-count playback
		const mid = new Request('https://cdn.designxdevelop.com/acme/site/prod/clip.webm', {
			headers: { Range: 'bytes=50-99' },
		});
		const midRes = await handleMediaStream(mid, object, env, fakeCtx, 'acme/site/prod/clip.webm');
		expect(midRes.status).toBe(206);
		expect(midRes.headers.get('Content-Type')).toBe('video/webm');
		expect(env.CDN_ANALYTICS.writeDataPoint).not.toHaveBeenCalled();

		// Same-origin preview does not count
		const preview = new Request('https://cdn.designxdevelop.com/acme/site/prod/clip.webm', {
			headers: { Range: 'bytes=0-49', 'Sec-Fetch-Site': 'same-origin' },
		});
		await handleMediaStream(preview, object, env, fakeCtx, 'acme/site/prod/clip.webm');
		expect(env.CDN_ANALYTICS.writeDataPoint).not.toHaveBeenCalled();

		// External start=0 playback counts once
		const startReq = new Request('https://cdn.designxdevelop.com/acme/site/prod/clip.webm', {
			headers: { Range: 'bytes=0-49', 'Sec-Fetch-Site': 'cross-site' },
		});
		const startRes = await handleMediaStream(startReq, object, env, fakeCtx, 'acme/site/prod/clip.webm');
		expect(startRes.status).toBe(206);
		expect(startRes.headers.get('Content-Range')).toBe('bytes 0-49/100');
		expect(env.CDN_ANALYTICS.writeDataPoint).toHaveBeenCalledTimes(1);
	});
});
