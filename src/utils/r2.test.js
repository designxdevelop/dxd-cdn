import { describe, expect, test } from 'vitest';
import { failedOnlyIfStatus, getR2Object, hasR2Body, listNonReservedObjects, r2GetOptions, r2KeyCandidates } from './r2.js';

describe('r2KeyCandidates', () => {
	test('includes the decoded path and the percent-encoded URL path', () => {
		const request = new Request('https://cdn.designxdevelop.com/heard/My%20File.js');
		expect(r2KeyCandidates(request, 'heard/My File.js')).toEqual(['heard/My File.js', 'heard/My%20File.js']);
	});

	test('does not duplicate when the path is already encoded', () => {
		const request = new Request('https://cdn.designxdevelop.com/heard/file.js');
		expect(r2KeyCandidates(request, 'heard/file.js')).toEqual(['heard/file.js']);
	});

	test('never returns reserved keys even when percent-encoded', () => {
		const request = new Request('https://cdn.designxdevelop.com/%5fcdn/tokens/abc.json');
		expect(r2KeyCandidates(request, '%5fcdn/tokens/abc.json')).toEqual([]);
	});
});

describe('listNonReservedObjects', () => {
	test('jumps straight over _cdn/ using startAfter instead of burning pages', async () => {
		const allKeys = [
			'0-early.txt',
			...Array.from({ length: 5 }, (_, i) => `_cdn/activity/${String(i).padStart(5, '0')}`),
			'_cdn0',
			'acme/site/prod/app.js',
		].sort();

		const calls = [];
		const bucket = {
			async list(options = {}) {
				calls.push(options);
				let matching = allKeys;
				if (options.startAfter) {
					matching = matching.filter((k) => k > options.startAfter);
				}
				const start = options.cursor ? Number(options.cursor) : 0;
				const page = matching.slice(start, start + 2);
				const next = start + page.length;
				return {
					objects: page.map((key) => ({ key })),
					truncated: next < matching.length,
					cursor: String(next),
				};
			},
		};

		const result = await listNonReservedObjects(bucket, { maxPages: 10 });
		expect(result.truncated).toBe(false);
		expect(result.objects.map((o) => o.key)).toEqual(['0-early.txt', '_cdn0', 'acme/site/prod/app.js']);
		// Page 1 sees 0-early.txt + _cdn/activity/00000, jumps with startAfter='_cdn/\uffff' straight to _cdn0 + acme/...
		expect(calls.length).toBe(2);
		expect(calls[1].startAfter).toBe('_cdn/\uffff');
	});
});

describe('r2GetOptions', () => {
	test('passes If-None-Match through as onlyIf', () => {
		const request = new Request('https://cdn.designxdevelop.com/a.js', {
			headers: { 'If-None-Match': '"abc"' },
		});
		const options = r2GetOptions(request);
		expect(options.onlyIf?.get('If-None-Match')).toBe('"abc"');
	});

	test('omits onlyIf when there are no preconditions', () => {
		const request = new Request('https://cdn.designxdevelop.com/a.js');
		expect(r2GetOptions(request)).toEqual({});
	});
});

describe('getR2Object', () => {
	test('returns metadata without a body when If-None-Match matches', async () => {
		const bucket = {
			get: async (_key, options) => {
				if (options?.onlyIf?.get('If-None-Match') === '"abc"') {
					return { httpEtag: '"abc"', httpMetadata: {} };
				}
				return { httpEtag: '"abc"', body: new ReadableStream(), httpMetadata: {} };
			},
		};
		const request = new Request('https://cdn.designxdevelop.com/a.js', {
			headers: { 'If-None-Match': '"abc"' },
		});
		const found = await getR2Object(bucket, request, 'a.js');
		expect(hasR2Body(found.object)).toBe(false);
		expect(found.object?.httpEtag).toBe('"abc"');
	});
});

describe('failedOnlyIfStatus', () => {
	test('returns 304 for If-None-Match and If-Modified-Since', () => {
		expect(
			failedOnlyIfStatus(
				new Request('https://cdn.designxdevelop.com/a.js', {
					headers: { 'If-None-Match': '"abc"' },
				}),
			),
		).toBe(304);
		expect(
			failedOnlyIfStatus(
				new Request('https://cdn.designxdevelop.com/a.js', {
					headers: { 'If-Modified-Since': 'Sat, 15 Aug 2026 00:00:00 GMT' },
				}),
			),
		).toBe(304);
	});

	test('returns 412 only for If-Match and If-Unmodified-Since', () => {
		expect(
			failedOnlyIfStatus(
				new Request('https://cdn.designxdevelop.com/a.js', {
					headers: { 'If-Match': '"abc"' },
				}),
			),
		).toBe(412);
		expect(
			failedOnlyIfStatus(
				new Request('https://cdn.designxdevelop.com/a.js', {
					headers: { 'If-Unmodified-Since': 'Sat, 15 Aug 2026 00:00:00 GMT' },
				}),
			),
		).toBe(412);
	});
});
