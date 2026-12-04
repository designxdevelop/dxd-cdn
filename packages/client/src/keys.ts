/** Long-lived versioned / content-hashed assets */
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/** Mutable live objects. Browsers revalidate on each navigation. */
export const MUTABLE_CACHE_CONTROL = 'public, max-age=0, must-revalidate';

/** @deprecated Use MUTABLE_CACHE_CONTROL */
export const LATEST_CACHE_CONTROL = MUTABLE_CACHE_CONTROL;

export const DEFAULT_CDN_ORIGIN = 'https://cdn.designxdevelop.com';

const RESERVED_PREFIXES = ['api/', 'admin/', '_cdn/', 'analytics/', 'gh/'];
const RESERVED_EXACT = new Set([
  'api',
  'admin',
  '_cdn',
  'analytics',
  'gh',
  'upload',
  'browse',
  'convert',
  'speed-test',
  'favicon.ico',
]);

/**
 * Join key segments. Strips slashes; rejects `.` / `..` segments, query/hash
 * characters, control characters, and reserved platform prefixes.
 * Prefer `{client}/{project}/{env}/…`.
 */
export function joinKey(...parts: Array<string | number>): string {
  const raw = parts
    .map((p) => String(p).replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/');

  if (!raw || /[\x00-\x1f\x7f?#]/.test(raw)) {
    throw new Error(`Invalid CDN object key: ${JSON.stringify(parts)}`);
  }

  const segments = raw.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error(`Invalid CDN object key: ${JSON.stringify(parts)}`);
  }

  if (RESERVED_EXACT.has(raw) || RESERVED_PREFIXES.some((prefix) => raw.startsWith(prefix))) {
    throw new Error(`Reserved CDN object key: ${JSON.stringify(parts)}`);
  }

  return raw;
}

/**
 * `personalization.js` + `abc123def456` → `personalization.abc123def456.js`
 */
export function hashedFilename(liveName: string, hash: string): string {
  const trimmed = String(liveName).replace(/^\/+|\/+$/g, '');
  const digest = String(hash);
  if (!trimmed || !/^[a-zA-Z0-9]+$/.test(digest)) {
    throw new Error(`Invalid hashed filename: ${JSON.stringify({ liveName, hash })}`);
  }
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0) return `${trimmed}.${digest}`;
  return `${trimmed.slice(0, dot)}.${digest}${trimmed.slice(dot)}`;
}

/** Public URL with each path segment percent-encoded; optional `?v=` for extra busting of mutable objects. */
export function publicUrl(origin: string, key: string, cacheBust?: string | number): string {
  const encodedPath = key
    .replace(/^\/+/, '')
    .split('/')
    .map(encodeURIComponent)
    .join('/');
  const base = `${origin.replace(/\/$/, '')}/${encodedPath}`;
  if (cacheBust === undefined || cacheBust === '') return base;
  return `${base}?v=${encodeURIComponent(String(cacheBust))}`;
}
