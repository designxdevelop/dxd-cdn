import {
  hashedFilename,
  IMMUTABLE_CACHE_CONTROL,
  MUTABLE_CACHE_CONTROL,
  publicUrl,
} from './keys.js';

export type PutObjectInput = {
  key: string;
  body: string | Uint8Array | ArrayBuffer;
  contentType: string;
  cacheControl: string;
  overwrite?: boolean;
};

export type PutObjectResult = {
  ok: true;
  key: string;
  url: string;
  cacheControl: string;
  /**
   * Whether the Worker dropped Cloudflare's cached copy of this key. Always
   * `false` for immutable snapshots, which are create-only and cannot go stale.
   * `false` on a live write means a publish may be served stale at the edge
   * until `LIVE_EDGE_MAX_AGE` elapses — worth logging in CI.
   */
  purged?: boolean;
  /** Lowercase hex SHA-256 of the stored bytes when available. */
  sha256?: string | null;
};

export type GetObjectMetaResult = {
  key: string;
  size: number;
  etag: string;
  uploaded: string;
  contentType: string | null;
  cacheControl: string | null;
  sha256?: string | null;
  url: string;
};

export type HeadObjectResult = {
  key: string;
  size: number;
  etag: string;
  lastModified: string | null;
  contentType: string | null;
  cacheControl: string | null;
  sha256: string | null;
};

export type ListObjectsInput = {
  /** Must be inside the token's scope. Omit to use the token's own prefix. */
  prefix?: string;
  /** Continue from a previous page's `cursor`. */
  cursor?: string;
  /** 1–1000. Defaults to R2's page size. */
  limit?: number;
  /** `/` to return folder prefixes instead of every key. */
  delimiter?: string;
};

export type ListedObject = {
  key: string;
  size: number;
  uploaded: string;
  etag: string;
  contentType: string | null;
  cacheControl: string | null;
};

export type ListObjectsResult = {
  prefix: string;
  objects: ListedObject[];
  /** Folder prefixes, when a `delimiter` was supplied. */
  prefixes: string[];
  truncated: boolean;
  cursor: string | null;
};

export type DxdCdnClientOptions = {
  /** e.g. https://cdn.designxdevelop.com */
  origin: string;
  /** A scoped app token (preferred) or the operator UPLOAD_PASSWORD. */
  token?: string;
  /** @deprecated Use `token`. Kept for backwards compatibility. */
  uploadPassword?: string;
  fetch?: typeof fetch;
  /** Per-request timeout in ms (default 30_000; 0 disables). */
  timeoutMs?: number;
  /** Retries on transient 429/5xx/network errors (default 2). */
  retries?: number;
};

export type PublishVersionedInput = {
  /** Directory prefix, e.g. `dxd-studio/countdown/prod/widgets/abc` */
  prefix: string;
  version: number | string;
  body: string | Uint8Array | ArrayBuffer;
  contentType: string;
  /** Filename for the live pointer (default `config.json`) */
  liveName?: string;
  /** Filename pattern for snapshot; `{version}` replaced (default `v{version}.json`) */
  versionedName?: string;
  immutableCacheControl: string;
  mutableCacheControl: string;
};

export type PublishHashedAssetInput = {
  /** Directory prefix, e.g. `heard/hp/prod` */
  prefix: string;
  /** Stable live filename, e.g. `personalization.js` */
  liveName: string;
  body: string | Uint8Array | ArrayBuffer;
  contentType: string;
  /** Content hash (caller computes; 8–16 hex chars is typical). */
  hash: string;
  immutableCacheControl?: string;
  mutableCacheControl?: string;
};

export type PublishVersionedResult = {
  versioned: PutObjectResult;
  live: PutObjectResult;
  /** Stable public URL embeds should fetch (no query) */
  liveUrl: string;
  versionedUrl: string;
  /**
   * True when the snapshot was already present with identical content, so this
   * publish only refreshed the live pointer. Re-running an unchanged deploy is
   * expected to land here rather than fail.
   */
  reusedExistingSnapshot: boolean;
};

/** Structured error thrown by `DxdCdnClient` on non-2xx responses. */
export class DxdCdnError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly key?: string;

  constructor(message: string, options: { status: number; code?: string; key?: string }) {
    super(message);
    this.name = 'DxdCdnError';
    this.status = options.status;
    this.code = options.code;
    this.key = options.key;
  }
}

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

function assertOk(res: Response, body: unknown): void {
  if (res.ok) return;
  const record = typeof body === 'object' && body ? (body as Record<string, unknown>) : null;
  const message = record && 'error' in record ? String(record.error) : `CDN request failed (${res.status})`;
  const code = record && typeof record.code === 'string' ? record.code : undefined;
  const key = record && typeof record.key === 'string' ? record.key : undefined;
  throw new DxdCdnError(message, { status: res.status, code, key });
}

/**
 * Authenticated client for `PUT|GET|HEAD|DELETE /api/objects`.
 * Project-agnostic — any DXD app or CI job can use this.
 */
export class DxdCdnClient {
  readonly origin: string;
  private readonly authToken: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly retries: number;

  constructor(options: DxdCdnClientOptions) {
    const authToken = (options.token ?? options.uploadPassword ?? '').trim();
    if (!authToken) {
      throw new Error('DxdCdnClient requires a `token` (or `uploadPassword`).');
    }
    this.origin = options.origin.replace(/\/$/, '');
    this.authToken = authToken;
    // Wrap default fetch so calling it never loses `globalThis` binding in browsers/Workers.
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.retries = Math.max(0, options.retries ?? 2);
  }

  private authHeaders(extra?: HeadersInit): Headers {
    const headers = new Headers(extra);
    headers.set('Authorization', `Bearer ${this.authToken}`);
    return headers;
  }

  private async request(input: string | URL, init: RequestInit): Promise<Response> {
    let attempt = 0;
    for (;;) {
      const signal =
        !init.signal && this.timeoutMs > 0 && typeof AbortSignal?.timeout === 'function'
          ? AbortSignal.timeout(this.timeoutMs)
          : init.signal;
      try {
        const res = await this.fetchImpl(input, signal ? { ...init, signal } : init);
        if (!RETRYABLE_STATUSES.has(res.status) || attempt >= this.retries) {
          return res;
        }
      } catch (error) {
        if (attempt >= this.retries) throw error;
      }
      const delayMs = Math.min(2000, 150 * 2 ** attempt);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      attempt++;
    }
  }

  async putObject(input: PutObjectInput): Promise<PutObjectResult> {
    const headers = this.authHeaders({
      'Content-Type': input.contentType,
      'X-DXD-Object-Key': input.key,
      'X-DXD-Cache-Control': input.cacheControl,
      'X-DXD-Overwrite': input.overwrite === false ? 'false' : 'true',
    });

    const res = await this.request(`${this.origin}/api/objects`, {
      method: 'PUT',
      headers,
      body: input.body as BodyInit,
    });

    const json = (await res.json().catch(() => ({}))) as PutObjectResult & { error?: string };
    assertOk(res, json);
    return json;
  }

  async headObject(key: string): Promise<HeadObjectResult | null> {
    const url = new URL(`${this.origin}/api/objects`);
    url.searchParams.set('key', key);

    const res = await this.request(url, {
      method: 'HEAD',
      headers: this.authHeaders(),
    });

    if (res.status === 404) return null;
    if (!res.ok) assertOk(res, null);

    return {
      key: res.headers.get('X-DXD-Object-Key') || key,
      size: Number(res.headers.get('X-DXD-Object-Size')) || 0,
      etag: res.headers.get('ETag') || '',
      lastModified: res.headers.get('Last-Modified'),
      contentType: res.headers.get('X-DXD-Content-Type'),
      cacheControl: res.headers.get('X-DXD-Cache-Control'),
      sha256: res.headers.get('X-DXD-SHA256'),
    };
  }

  async getObjectMeta(key: string): Promise<GetObjectMetaResult | null> {
    const url = new URL(`${this.origin}/api/objects`);
    url.searchParams.set('key', key);
    url.searchParams.set('as', 'meta');

    const res = await this.request(url, {
      method: 'GET',
      headers: this.authHeaders(),
    });

    if (res.status === 404) return null;
    const json = (await res.json().catch(() => ({}))) as GetObjectMetaResult & { error?: string };
    assertOk(res, json);
    return json;
  }

  /** Needs the `delete` op. Resolves false when there was nothing to delete. */
  async deleteObject(key: string): Promise<boolean> {
    const url = new URL(`${this.origin}/api/objects`);
    url.searchParams.set('key', key);

    const res = await this.request(url, {
      method: 'DELETE',
      headers: this.authHeaders(),
    });

    if (res.status === 404) return false;
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    assertOk(res, json);
    return true;
  }

  /**
   * One page of a scoped listing. Needs the `list` op. Keep calling with
   * `cursor` while `truncated` is true. Omit `prefix` to use the token's own.
   */
  async listObjects(input: ListObjectsInput = {}): Promise<ListObjectsResult> {
    const url = new URL(`${this.origin}/api/objects/list`);
    if (input.prefix) url.searchParams.set('prefix', input.prefix);
    if (input.cursor) url.searchParams.set('cursor', input.cursor);
    if (input.limit) url.searchParams.set('limit', String(input.limit));
    if (input.delimiter) url.searchParams.set('delimiter', input.delimiter);

    const res = await this.request(url, {
      method: 'GET',
      headers: this.authHeaders(),
    });

    const json = (await res.json().catch(() => ({}))) as ListObjectsResult & { error?: string };
    assertOk(res, json);
    return json;
  }

  /** Every key under a prefix, following the cursor for you. */
  async listAllObjects(input: Omit<ListObjectsInput, 'cursor'> = {}): Promise<ListedObject[]> {
    const objects: ListedObject[] = [];
    let cursor: string | undefined;

    do {
      const page = await this.listObjects({ ...input, cursor });
      objects.push(...page.objects);
      cursor = page.cursor ?? undefined;
    } while (cursor);

    return objects;
  }

  async getObjectBody(key: string): Promise<{ contentType: string; body: string } | null> {
    const url = new URL(`${this.origin}/api/objects`);
    url.searchParams.set('key', key);
    url.searchParams.set('as', 'body');

    const res = await this.request(url, {
      method: 'GET',
      headers: this.authHeaders(),
    });

    if (res.status === 404) return null;
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      assertOk(res, json);
    }

    return {
      contentType: res.headers.get('Content-Type') || 'application/octet-stream',
      body: await res.text(),
    };
  }

  /** Binary-safe authenticated object download. */
  async getObjectBytes(key: string): Promise<{ contentType: string; bytes: Uint8Array } | null> {
    const url = new URL(`${this.origin}/api/objects`);
    url.searchParams.set('key', key);
    url.searchParams.set('as', 'body');

    const res = await this.request(url, {
      method: 'GET',
      headers: this.authHeaders(),
    });

    if (res.status === 404) return null;
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      assertOk(res, json);
    }

    return {
      contentType: res.headers.get('Content-Type') || 'application/octet-stream',
      bytes: new Uint8Array(await res.arrayBuffer()),
    };
  }

  /** Unauthenticated public GET (what browsers / embeds use). */
  async fetchPublic(key: string, cacheBust?: string | number): Promise<Response> {
    return this.request(publicUrl(this.origin, key, cacheBust), {
      method: 'GET',
      headers: { Accept: 'application/json, */*' },
    });
  }

  /**
   * Write an immutable snapshot + overwrite the live pointer at the same prefix.
   * Used by Studio widget publish and any other versioned artifact pipeline.
   */
  async publishVersioned(input: PublishVersionedInput): Promise<PublishVersionedResult> {
    const liveName = input.liveName ?? 'config.json';
    const snapshotName = (input.versionedName ?? 'v{version}.json').replace(
      '{version}',
      String(input.version),
    );
    return this.publishLiveAndSnapshot({
      prefix: input.prefix,
      liveName,
      snapshotName,
      body: input.body,
      contentType: input.contentType,
      immutableCacheControl: input.immutableCacheControl,
      mutableCacheControl: input.mutableCacheControl,
    });
  }

  /**
   * Hashed snapshot + overwrite of the stable live filename.
   */
  async publishHashedAsset(input: PublishHashedAssetInput): Promise<PublishVersionedResult> {
    return this.publishLiveAndSnapshot({
      prefix: input.prefix,
      liveName: input.liveName,
      snapshotName: hashedFilename(input.liveName, input.hash),
      body: input.body,
      contentType: input.contentType,
      immutableCacheControl: input.immutableCacheControl ?? IMMUTABLE_CACHE_CONTROL,
      mutableCacheControl: input.mutableCacheControl ?? MUTABLE_CACHE_CONTROL,
    });
  }

  private async publishLiveAndSnapshot(input: {
    prefix: string;
    liveName: string;
    snapshotName: string;
    body: string | Uint8Array | ArrayBuffer;
    contentType: string;
    immutableCacheControl: string;
    mutableCacheControl: string;
  }): Promise<PublishVersionedResult> {
    const prefix = input.prefix.replace(/\/$/, '');
    const versionedKey = `${prefix}/${input.snapshotName}`;
    const liveKey = `${prefix}/${input.liveName}`;

    let versioned: PutObjectResult;
    let reusedExistingSnapshot = false;

    try {
      versioned = await this.putObject({
        key: versionedKey,
        body: input.body,
        contentType: input.contentType,
        cacheControl: input.immutableCacheControl,
        overwrite: false,
      });
    } catch (error) {
      // Snapshot writes are create-only, so redeploying unchanged content hits
      // 409. That is the success case for an idempotent deploy, as long as what
      // is already there matches both byte length and SHA-256 checksum (when available).
      if (!isObjectExistsError(error)) throw error;

      const existing = await this.getObjectMeta(versionedKey);
      const expectedSize = byteLength(input.body);
      const sizeMatches = Boolean(existing && existing.size === expectedSize);
      let hashMatches = true;
      if (sizeMatches && existing?.sha256) {
        const expectedHash = await sha256Hex(input.body);
        hashMatches = existing.sha256.toLowerCase() === expectedHash;
      }

      if (!existing || !sizeMatches || !hashMatches) {
        throw new Error(
          `Snapshot ${versionedKey} already exists with different content ` +
            `(${existing ? `${existing.size} bytes` : 'unreadable'}, expected ${expectedSize}). ` +
            `Snapshot keys are immutable; publish under a new hash or version.`,
        );
      }

      reusedExistingSnapshot = true;
      versioned = {
        ok: true,
        key: existing.key,
        url: existing.url,
        cacheControl: existing.cacheControl ?? input.immutableCacheControl,
        sha256: existing.sha256,
      };
    }

    const live = await this.putObject({
      key: liveKey,
      body: input.body,
      contentType: input.contentType,
      cacheControl: input.mutableCacheControl,
      overwrite: true,
    });

    return {
      versioned,
      live,
      liveUrl: publicUrl(this.origin, liveKey),
      versionedUrl: publicUrl(this.origin, versionedKey),
      reusedExistingSnapshot,
    };
  }
}

/** The Worker answers a create-only collision with 409 (`EXISTS`). */
function isObjectExistsError(error: unknown): boolean {
  if (error instanceof DxdCdnError) {
    return error.status === 409 || error.code === 'EXISTS';
  }
  return error instanceof Error && /\bObject exists\b/.test(error.message);
}

function toBytes(body: string | Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) {
    const copy = new Uint8Array(body.byteLength);
    copy.set(body);
    return copy;
  }
  return new Uint8Array(body);
}

function byteLength(body: string | Uint8Array | ArrayBuffer): number {
  if (typeof body === 'string') return new TextEncoder().encode(body).length;
  return body.byteLength;
}

async function sha256Hex(body: string | Uint8Array | ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', toBytes(body));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
