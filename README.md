# DXD CDN

A hybrid CDN using Cloudflare Workers and R2 storage. Supports file upload/browsing with multi-client organization, GitHub proxy with versioning/minification, direct R2 file serving, and a **programmatic Objects API** (`PUT|GET /api/objects`) with a shared TypeScript client (`packages/client` → `@dxd/cdn`) for any DXD project.

## Features

### File Management
- 🔐 Admin panel at `/admin` behind Cloudflare Access: browse, search, upload, replace, purge, delete, usage
- 📂 Filters by client/project/env
- 📊 File analytics tracking (request count, first/last served)
- 🗑️ File deletion via API
- 🎬 MP4 streaming with range request support
- 🔁 Live URLs revalidate in the browser (republish without a hard refresh)
- 📦 Objects API + `@dxd/cdn` client (and optional `CdnObjects` Worker binding)

### GitHub Proxy (Legacy)
- 🌍 Global CDN via Cloudflare's edge network
- 📦 Serves files from public and private GitHub repositories
- 🏷️ Version control support (releases and commit hashes)
- 🔄 Automatic minification for JS and CSS files
- 💾 R2 caching for improved performance
- 🗜️ Automatic compression for script/link requests

### Tools
- 🔄 JSDelivr URL conversion support
- 🚀 Pre-caching option for faster delivery

## Project Structure

```
src/
  index.js              # Main entry point, origin isolation & route table
  routing.js            # Public path routing (/gh/ prefix vs R2 object key)
  config/
    constants.js        # Content types, streamable types, reserved keys, cache policies
  handlers/
    admin.js            # /admin panel and /admin/api/* (Cloudflare Access)
    api.js              # Legacy operator routes (/api/files, /api/file-stats, …)
    objects-api.js      # PUT|GET|HEAD|DELETE /api/objects & /api/objects/list
    responses.js        # GitHub proxy response handling
    streaming.js        # RFC 9110 Range streaming for video/audio
  services/
    access.js           # Cloudflare Access JWT verification + JWKS caching
    analytics.js        # Workers Analytics Engine telemetry + SQL/R2 stats
    cdn-objects.js      # CdnObjects WorkerEntrypoint (service binding)
    github.js           # GitHub API integration + optional repo allowlist
    history.js          # Versions, activity log, nightly pruning
    minification.js     # JS/CSS minification (Terser, css-tree)
    objects.js          # R2 put/get/move/restore/list + scope enforcement
    scopes.js           # APP_TOKENS + panel token scope resolution
    tokens.js           # Admin panel app token minting/listing/revocation
    traffic.js          # Cloudflare GraphQL Analytics integration
  templates/
    pages.js            # Special tool pages (/convert, /speed-test) with nonce CSP
    html/
      admin.html        # Admin panel UI
      portal.html       # GitHub/JSDelivr URL converter
      speed-test.html   # CDN speed comparison tool
  utils/
    cache.js            # Public GET Cache-Control / ETag / 304 / cache tags
    cors.js             # CORS headers & preflight utilities
    files.js            # Fuzzy search, legacy R2 counter read/write, listing
    purge.js            # Purge-on-write for Workers Caching
    r2.js               # Key fallback, conditional GET, O(1) reserved-skip listing
packages/
  client/               # @dxd/cdn TypeScript client
```

## Setup Instructions

### 1. Cloudflare Setup

1. Create a Cloudflare account if you don't have one
2. Install Wrangler CLI:
   ```bash
   npm install -g wrangler
   ```
3. Login to Cloudflare via Wrangler:
   ```bash
   wrangler login
   ```

### 2. R2 Bucket Setup

1. Create an R2 bucket in Cloudflare Dashboard:
   - Go to R2 section
   - Click "Create bucket"
   - Name it `dxd-cdn` (or update wrangler.toml if using a different name)

2. Update wrangler.toml with your bucket details (already configured if using default name)

### 3. Secrets Setup

```bash
# Required for file upload/browse authentication and operator API access
wrangler secret put UPLOAD_PASSWORD

# Required for GitHub proxy functionality
wrangler secret put GITHUB_TOKEN

# Optional: scoped per-app tokens for the Objects API
# node scripts/mint-app-token.mjs --app heard --prefixes heard/ --ops put,get
wrangler secret put APP_TOKENS
```

For the GitHub token:
- Go to GitHub.com → Settings → Developer Settings → Personal Access Tokens
- Select scopes: `public_repo` (public only) or `repo` (private repos)

### 4. Custom Domain Setup (Optional)

1. Add your domain in Cloudflare Dashboard:
   - Go to Workers & Pages → Select your worker → Add Custom Domain

2. Update wrangler.toml:
   ```toml
   routes = [
       { pattern = "your-domain.com", custom_domain = true }
   ]
   ```

## Deployment

```bash
npm install
npm run deploy
```

## Usage

### Admin panel

Visit `https://your-domain.com/admin` and sign in through Cloudflare Access to:
- Browse files as folders with thumbnails and previews, and search any subtree
- Drop files or whole folders anywhere to upload into the current folder; an existing file is only replaced when you say so
- Copy a URL or a ready-made HTML tag, and purge edge copies, one file or many at once
- Rename, move and delete (owners only)
- See storage per client, the largest and newest files, and request counts

There is no password: the signed-in person is the credential, and the browser
never holds a bucket token. Setup and the security model are in
[docs/admin-panel.md](docs/admin-panel.md). `/browse` and `/upload` redirect here.

Upload paths go through the same key rules as the Objects API, so traversal
(`../../escaped`) and the reserved prefixes below are rejected rather than stored
as literal keys.

### URL Converter Tool

Visit `https://your-domain.com/convert` for a web interface to:
- Convert GitHub URLs to CDN URLs
- Convert JSDelivr URLs to CDN URLs
- Select versions or commit hashes
- Toggle minification
- Pre-cache files

## API Endpoints

The `/api/objects` routes take a scoped app token or `UPLOAD_PASSWORD` as `Authorization: Bearer <token>`. Every other `/api/` route is operator-only and takes `Authorization: Bearer <UPLOAD_PASSWORD>`. Tokens are never read from the URL (`?password=` is not accepted). `/admin/api/*` belongs to the admin panel and takes a Cloudflare Access sign-in instead of a token. JSON APIs send `Cache-Control: no-store`.

| Endpoint | Method | Auth | Description |
|----------|--------|------|-------------|
| `/api/objects` | PUT | App token or operator | Store an object (`X-DXD-Object-Key`, optional `X-DXD-Cache-Control` / `X-DXD-Overwrite`); needs `put` |
| `/api/objects` | GET | App token or operator | Authenticated meta or body (`?key=` and `as=meta` or `as=body`); needs `get` |
| `/api/objects` | HEAD | App token or operator | Metadata in headers (`?key=`); needs `get` |
| `/api/objects` | DELETE | App token or operator | Delete an object (`?key=`); needs `delete` |
| `/api/objects/list` | GET | App token or operator | Paginated listing (`?prefix=&cursor=&limit=&delimiter=`); needs `list` |
| `/api/files` | GET | Operator | List files with optional search/filter |
| `/api/file-stats` | GET | Operator | Get analytics for a specific file |
| `/api/file-content` | GET | Operator | Get HTML file content |
| `/api/delete-file` | DELETE | Operator | Delete a file, its counters and its edge copy |

### Query Parameters

**`/api/files`**
- `search` - Fuzzy search query
- `client` - Filter by client name
- `project` - Filter by project (format: `client/project`)
- `env` - Filter by environment (`staging` or `prod`)

**`/api/file-stats` and `/api/file-content`**
- `file` - Full file path

**`/api/delete-file`**
- `file` - Full file path to delete

**`/api/objects`**
- `key` - Object key (or `X-DXD-Object-Key` on PUT)
- `as` - `meta` (default) or `body` on GET

**`/api/objects/list`**
- `prefix` - Key prefix, which must be inside the token's scope
- `cursor` - Continue from a previous page's `cursor`
- `limit` - 1–1000 (default 1000)
- `delimiter` - `/` to return folder prefixes instead of every key

## Development

```bash
npm run dev    # Start local dev server
npm test       # Client tests + Worker tests (Workers runtime, local R2)
npm run deploy # Deploy to Cloudflare
```

Worker tests run inside `workerd` via `@cloudflare/vitest-pool-workers`, so
`src/index.test.js` exercises real routing against a local R2 bucket.

With `npm run dev` running in another terminal, `./scripts/smoke.sh` walks the
documented end-to-end path: authenticated PUT, authenticated meta GET, public
GET, ETag revalidation, republish, and the `/gh/` redirect. It reads
`UPLOAD_PASSWORD` from `.dev.vars` and only ever talks to `localhost:8787`
unless you override `ORIGIN`.

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `UPLOAD_PASSWORD` | Yes | Operator token for the HTTP APIs, whole bucket. Not used by `/admin` |
| `ACCESS_TEAM_DOMAIN` | For `/admin` | Cloudflare Access team domain, e.g. `your-team.cloudflareaccess.com` |
| `ACCESS_AUD` | For `/admin` | Audience (AUD) tag of the Access application covering `/admin` |
| `ADMIN_OWNERS` | No | Comma-separated emails allowed to delete from the panel |
| `APP_TOKENS` | No | JSON of scoped per-app tokens keyed by `sha256(token)`. Without it, only the operator token works |
| `CF_ZONE_ID` | For Traffic | Zone id, for the admin panel's Traffic view |
| `CF_ANALYTICS_TOKEN` | For Traffic | Secret. API token with Zone → Analytics → Read only |
| `GITHUB_TOKEN` | For GitHub proxy | GitHub token for release and commit lookups; never used to fetch files, so private repos are not served |
| `ENVIRONMENT` | No | Set to "production" in prod |
| `PUBLIC_ORIGIN` | No | Public origin in RPC/service-binding URLs (HTTP handlers use the request origin). Production: `https://cdn.designxdevelop.com` |
| `LIVE_EDGE_MAX_AGE` | No | Seconds Cloudflare may cache a live object. `0` (default) means no edge copy |

## File Path Convention

Recommended structure for uploaded files:
```
/:client/:project/:env/:filename
```

Examples:
- `acme/website/prod/logo.svg`
- `acme/website/staging/hero-video.mp4`
- `bigcorp/landing-page/prod/styles.css`

### Reserved prefixes

`api/`, `admin/`, `_cdn/`, `analytics/`, and `gh/` (plus exact top-level roots like `admin`, `api`, `_cdn`, `convert`, `speed-test`) belong to the platform: writes are rejected and the public path returns `404` (including percent-encoded and `/gh/` paths). Matching is per path segment, so `analytics-dashboard/prod/a.js` is an ordinary key.

Public asset serves are recorded to **Cloudflare Workers Analytics Engine** (`CDN_ANALYTICS` binding, dataset `dxd_cdn_requests`) with zero R2 write cost. Historical R2 counters under `_cdn/analytics/` and `analytics/` remain readable.

### Caching Strategy

- GitHub releases cached 5 minutes in-memory
- Hashed / versioned assets (and GitHub `/gh/:repo/:version/:file`): 1 year `immutable`, with a real Cloudflare edge copy
- Live objects (`config.json`, `personalization.js`, web uploads): `public, max-age=0, must-revalidate` for browsers. Cloudflare holds a copy for `LIVE_EDGE_MAX_AGE` seconds — `0` by default, meaning no edge copy and instantly visible republishes
- Every live write purges its own `dxd-cdn-key:{key}` cache tag, so one publish evicts one object
- Operator and tool pages (`/browse`, `/upload`, `/convert`, `/speed-test`) are `private, no-store`
- PUT `/api/objects` allowlists only those two `Cache-Control` strings
- API JSON responses use `no-store`

Raising `LIVE_EDGE_MAX_AGE` makes live URLs edge-fast but depends on purge
working; verify it first, then flip the value. The checklist is in
[docs/api-objects.md](docs/api-objects.md#live-objects-at-the-edge).

After deploying this Worker, **republish existing live keys**. Overwriting R2 updates new visitors. Browsers that already stored the URL as `immutable` will not recheck until they drop that entry — those clients need a new URL (hashed/versioned filename) or an explicit cache purge.

See [docs/api-objects.md](docs/api-objects.md) and [docs/connect-a-worker.md](docs/connect-a-worker.md).

## Limitations

- Minification only supported for JS and CSS files, up to 1 MB; larger files, or JS that does not parse, are served unminified
- R2 storage limits based on your Cloudflare plan
- GitHub API rate limits apply when fetching new files
- Private repos require `repo` scope GitHub token
