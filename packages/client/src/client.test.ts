import { describe, expect, it, vi } from 'vitest';
import { DxdCdnClient, DxdCdnError } from './client.js';
import { IMMUTABLE_CACHE_CONTROL, MUTABLE_CACHE_CONTROL } from './keys.js';

describe('publishHashedAsset', () => {
  it('writes a hashed snapshot then overwrites the live filename', async () => {
    const puts: Array<{ key: string; cache: string; overwrite: string | null }> = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const key = headers.get('X-DXD-Object-Key') || '';
      const cache = headers.get('X-DXD-Cache-Control') || '';
      puts.push({ key, cache, overwrite: headers.get('X-DXD-Overwrite') });
      return new Response(
        JSON.stringify({
          ok: true,
          key,
          url: `https://cdn.designxdevelop.com/${key}`,
          cacheControl: cache,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const cdn = new DxdCdnClient({
      origin: 'https://cdn.designxdevelop.com',
      uploadPassword: 'secret',
      fetch: fetchImpl as unknown as typeof fetch,
    });

    const result = await cdn.publishHashedAsset({
      prefix: 'heard/hp/prod',
      liveName: 'personalization.js',
      hash: 'abc123def456',
      body: 'console.log(1)',
      contentType: 'application/javascript; charset=utf-8',
    });

    expect(puts).toEqual([
      {
        key: 'heard/hp/prod/personalization.abc123def456.js',
        cache: IMMUTABLE_CACHE_CONTROL,
        overwrite: 'false',
      },
      {
        key: 'heard/hp/prod/personalization.js',
        cache: MUTABLE_CACHE_CONTROL,
        overwrite: 'true',
      },
    ]);
    expect(result.liveUrl).toBe('https://cdn.designxdevelop.com/heard/hp/prod/personalization.js');
    expect(result.versionedUrl).toBe(
      'https://cdn.designxdevelop.com/heard/hp/prod/personalization.abc123def456.js',
    );
  });

  it('does not start the live PUT until the snapshot PUT finishes', async () => {
    let finishSnapshot!: (response: Response) => void;
    const snapshotHeld = new Promise<Response>((resolve) => {
      finishSnapshot = resolve;
    });
    const puts: string[] = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const key = new Headers(init?.headers).get('X-DXD-Object-Key') || '';
      puts.push(key);
      if (key.endsWith('personalization.abc123def456.js')) {
        return snapshotHeld;
      }
      return new Response(
        JSON.stringify({
          ok: true,
          key,
          url: `https://cdn.designxdevelop.com/${key}`,
          cacheControl: MUTABLE_CACHE_CONTROL,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const cdn = new DxdCdnClient({
      origin: 'https://cdn.designxdevelop.com',
      uploadPassword: 'secret',
      fetch: fetchImpl as unknown as typeof fetch,
    });

    const pending = cdn.publishHashedAsset({
      prefix: 'heard/hp/prod',
      liveName: 'personalization.js',
      hash: 'abc123def456',
      body: 'console.log(1)',
      contentType: 'application/javascript; charset=utf-8',
    });

    await vi.waitFor(() => {
      expect(puts).toEqual(['heard/hp/prod/personalization.abc123def456.js']);
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    finishSnapshot!(
      new Response(
        JSON.stringify({
          ok: true,
          key: 'heard/hp/prod/personalization.abc123def456.js',
          url: 'https://cdn.designxdevelop.com/heard/hp/prod/personalization.abc123def456.js',
          cacheControl: IMMUTABLE_CACHE_CONTROL,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    await pending;
    expect(puts).toEqual([
      'heard/hp/prod/personalization.abc123def456.js',
      'heard/hp/prod/personalization.js',
    ]);
  });

  it('does not overwrite live if the snapshot PUT fails', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const key = new Headers(init?.headers).get('X-DXD-Object-Key') || '';
      if (key.endsWith('personalization.abc123def456.js')) {
        return new Response(JSON.stringify({ error: 'Key is outside this token scope', key }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, key, url: `https://cdn.designxdevelop.com/${key}` }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const cdn = new DxdCdnClient({
      origin: 'https://cdn.designxdevelop.com',
      uploadPassword: 'secret',
      fetch: fetchImpl as unknown as typeof fetch,
    });

    await expect(
      cdn.publishHashedAsset({
        prefix: 'heard/hp/prod',
        liveName: 'personalization.js',
        hash: 'abc123def456',
        body: 'console.log(1)',
        contentType: 'application/javascript; charset=utf-8',
      }),
    ).rejects.toThrow(/outside this token scope/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('deleteObject', () => {
  it('resolves true on success and false when the key is already gone', async () => {
    const requests: Array<{ url: string; method: string }> = [];
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      requests.push({ url: href, method: init?.method || 'GET' });
      if (href.includes('absent')) {
        return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
      }
      return new Response(JSON.stringify({ ok: true, key: 'heard/a.js', purged: true }), {
        status: 200,
      });
    });

    const cdn = new DxdCdnClient({
      origin: 'https://cdn.designxdevelop.com',
      uploadPassword: 'secret',
      fetch: fetchImpl as unknown as typeof fetch,
    });

    expect(await cdn.deleteObject('heard/a.js')).toBe(true);
    expect(await cdn.deleteObject('heard/absent.js')).toBe(false);
    expect(requests.map((request) => request.method)).toEqual(['DELETE', 'DELETE']);
    expect(requests[0].url).toBe(
      'https://cdn.designxdevelop.com/api/objects?key=heard%2Fa.js',
    );
  });

  it('throws on a scope rejection rather than reporting nothing to delete', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: 'Key is outside this token scope' }), {
          status: 403,
        }),
    );

    const cdn = new DxdCdnClient({
      origin: 'https://cdn.designxdevelop.com',
      uploadPassword: 'app-token',
      fetch: fetchImpl as unknown as typeof fetch,
    });

    await expect(cdn.deleteObject('acme/a.js')).rejects.toThrow(/outside this token scope/);
  });
});

describe('listAllObjects', () => {
  it('follows the cursor until the listing is complete', async () => {
    const pages = [
      { prefix: 'heard/', objects: [{ key: 'heard/a.js' }], prefixes: [], truncated: true, cursor: 'c1' },
      { prefix: 'heard/', objects: [{ key: 'heard/b.js' }], prefixes: [], truncated: true, cursor: 'c2' },
      { prefix: 'heard/', objects: [{ key: 'heard/c.js' }], prefixes: [], truncated: false, cursor: null },
    ];
    const cursors: Array<string | null> = [];
    const fetchImpl = vi.fn(async (url: string | URL) => {
      const parsed = new URL(String(url));
      cursors.push(parsed.searchParams.get('cursor'));
      return new Response(JSON.stringify(pages.shift()), { status: 200 });
    });

    const cdn = new DxdCdnClient({
      origin: 'https://cdn.designxdevelop.com',
      uploadPassword: 'secret',
      fetch: fetchImpl as unknown as typeof fetch,
    });

    const objects = await cdn.listAllObjects({ prefix: 'heard/' });

    expect(objects.map((object) => object.key)).toEqual(['heard/a.js', 'heard/b.js', 'heard/c.js']);
    expect(cursors).toEqual([null, 'c1', 'c2']);
  });
});

describe('publishHashedAsset idempotency', () => {
  function worker(options: { snapshotExists: boolean; existingSize?: number }) {
    const calls: Array<{ method: string; key: string }> = [];
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const method = init?.method || 'GET';
      const key = headers.get('X-DXD-Object-Key') || new URL(String(url)).searchParams.get('key') || '';
      calls.push({ method, key });

      const isSnapshot = key.includes('.abc123.');

      if (method === 'PUT' && isSnapshot && options.snapshotExists) {
        return new Response(JSON.stringify({ error: 'Object exists', key }), { status: 409 });
      }
      if (method === 'GET' && isSnapshot) {
        return new Response(
          JSON.stringify({
            key,
            size: options.existingSize,
            etag: '"e"',
            uploaded: '2026-01-01T00:00:00.000Z',
            contentType: 'application/javascript; charset=utf-8',
            cacheControl: IMMUTABLE_CACHE_CONTROL,
            url: `https://cdn.designxdevelop.com/${key}`,
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          key,
          url: `https://cdn.designxdevelop.com/${key}`,
          cacheControl: headers.get('X-DXD-Cache-Control') || '',
        }),
        { status: 201 },
      );
    });

    const cdn = new DxdCdnClient({
      origin: 'https://cdn.designxdevelop.com',
      uploadPassword: 'secret',
      fetch: fetchImpl as unknown as typeof fetch,
    });

    return { cdn, calls };
  }

  const body = 'console.log(1)';

  it('still publishes the live pointer when the snapshot is already there unchanged', async () => {
    const { cdn, calls } = worker({ snapshotExists: true, existingSize: body.length });

    const result = await cdn.publishHashedAsset({
      prefix: 'heard/hp/prod',
      liveName: 'personalization.js',
      hash: 'abc123',
      body,
      contentType: 'application/javascript; charset=utf-8',
    });

    expect(result.reusedExistingSnapshot).toBe(true);
    expect(result.versioned.key).toBe('heard/hp/prod/personalization.abc123.js');
    expect(result.live.key).toBe('heard/hp/prod/personalization.js');
    expect(calls).toEqual([
      { method: 'PUT', key: 'heard/hp/prod/personalization.abc123.js' },
      { method: 'GET', key: 'heard/hp/prod/personalization.abc123.js' },
      { method: 'PUT', key: 'heard/hp/prod/personalization.js' },
    ]);
  });

  it('refuses to continue when the existing snapshot is different content', async () => {
    const { cdn, calls } = worker({ snapshotExists: true, existingSize: 999 });

    await expect(
      cdn.publishHashedAsset({
        prefix: 'heard/hp/prod',
        liveName: 'personalization.js',
        hash: 'abc123',
        body,
        contentType: 'application/javascript; charset=utf-8',
      }),
    ).rejects.toThrow(/already exists with different content/);

    expect(calls.some((call) => call.key === 'heard/hp/prod/personalization.js')).toBe(false);
  });

  it('reports a first-time publish as not reused', async () => {
    const { cdn } = worker({ snapshotExists: false });

    const result = await cdn.publishHashedAsset({
      prefix: 'heard/hp/prod',
      liveName: 'personalization.js',
      hash: 'abc123',
      body,
      contentType: 'application/javascript; charset=utf-8',
    });

    expect(result.reusedExistingSnapshot).toBe(false);
  });

  it('rejects equal-length snapshot collision when sha256 differs', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      if ((init?.method || 'GET') === 'PUT') {
        return new Response(JSON.stringify({ error: 'Object exists', code: 'EXISTS' }), { status: 409 });
      }
      return new Response(
        JSON.stringify({
          key: 'studio/w/v1.json',
          size: '{"v":2}'.length,
          etag: '"e"',
          uploaded: '2026-01-01T00:00:00.000Z',
          contentType: 'application/json',
          cacheControl: IMMUTABLE_CACHE_CONTROL,
          sha256: '0'.repeat(64),
          url: 'https://cdn.designxdevelop.com/studio/w/v1.json',
        }),
        { status: 200 },
      );
    });

    const cdn = new DxdCdnClient({
      origin: 'https://cdn.designxdevelop.com',
      token: 'dxd_studio_abc',
      fetch: fetchImpl as unknown as typeof fetch,
      retries: 0,
    });

    await expect(
      cdn.publishVersioned({
        prefix: 'studio/w',
        version: 1,
        body: '{"v":2}',
        contentType: 'application/json',
        immutableCacheControl: IMMUTABLE_CACHE_CONTROL,
        mutableCacheControl: MUTABLE_CACHE_CONTROL,
      }),
    ).rejects.toThrow(/already exists with different content/);
  });
});

describe('DxdCdnClient extras: headObject, getObjectBytes, DxdCdnError, retries', () => {
  it('headObject parses metadata headers and returns null on 404', async () => {
    const fetchImpl = vi.fn(async (url: string | URL) => {
      if (String(url).includes('missing')) return new Response(null, { status: 404 });
      return new Response(null, {
        status: 200,
        headers: {
          ETag: '"abc"',
          'Last-Modified': 'Thu, 01 Jan 2026 00:00:00 GMT',
          'X-DXD-Object-Key': 'heard/a.js',
          'X-DXD-Object-Size': '42',
          'X-DXD-Content-Type': 'application/javascript',
          'X-DXD-Cache-Control': MUTABLE_CACHE_CONTROL,
          'X-DXD-SHA256': 'f'.repeat(64),
        },
      });
    });

    const cdn = new DxdCdnClient({
      origin: 'https://cdn.designxdevelop.com',
      token: 'dxd_heard_abc',
      fetch: fetchImpl as unknown as typeof fetch,
    });

    expect(await cdn.headObject('heard/missing.js')).toBeNull();
    expect(await cdn.headObject('heard/a.js')).toEqual({
      key: 'heard/a.js',
      size: 42,
      etag: '"abc"',
      lastModified: 'Thu, 01 Jan 2026 00:00:00 GMT',
      contentType: 'application/javascript',
      cacheControl: MUTABLE_CACHE_CONTROL,
      sha256: 'f'.repeat(64),
    });
  });

  it('getObjectBytes preserves raw binary bytes', async () => {
    const binary = new Uint8Array([0, 1, 2, 255, 254, 128]);
    const fetchImpl = vi.fn(
      async () => new Response(binary, { status: 200, headers: { 'Content-Type': 'image/png' } }),
    );
    const cdn = new DxdCdnClient({
      origin: 'https://cdn.designxdevelop.com',
      token: 'dxd_heard_abc',
      fetch: fetchImpl as unknown as typeof fetch,
    });

    const result = await cdn.getObjectBytes('heard/logo.png');
    expect(result?.contentType).toBe('image/png');
    expect([...(result?.bytes ?? [])]).toEqual([0, 1, 2, 255, 254, 128]);
  });

  it('throws DxdCdnError with status and code, and retries transient 503', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls++;
      if (calls === 1) return new Response(JSON.stringify({ error: 'Unavailable' }), { status: 503 });
      return new Response(JSON.stringify({ error: 'Key is outside this token scope', code: 'FORBIDDEN', key: 'other/a.js' }), {
        status: 403,
      });
    });

    const cdn = new DxdCdnClient({
      origin: 'https://cdn.designxdevelop.com',
      token: 'dxd_heard_abc',
      fetch: fetchImpl as unknown as typeof fetch,
      retries: 1,
    });

    let caught: unknown;
    try {
      await cdn.getObjectMeta('other/a.js');
    } catch (error) {
      caught = error;
    }
    expect(calls).toBe(2);
    expect(caught).toBeInstanceOf(DxdCdnError);
    expect((caught as DxdCdnError).status).toBe(403);
    expect((caught as DxdCdnError).code).toBe('FORBIDDEN');
  });
});
