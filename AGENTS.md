# DXD CDN

Cloudflare Worker CDN for uploads, browsing, GitHub proxying, and direct R2 serving.

## Commands

- `npm run dev` (or `npm run start`) runs local Wrangler development.
- `npm run typecheck` checks both the Worker (`tsconfig.json`, `checkJs: true`) and `@dxd/cdn`; `npm run build:client` builds `@dxd/cdn` declarations/JS; `npm test` runs the client tests plus the Worker tests inside `workerd` against a local R2 bucket.
- CI (`.github/workflows/ci.yml`) runs `npm ci`, the typecheck, `npm run build:client`, `npm test`, and a `wrangler deploy --dry-run` build on every pull request and on pushes to `main`.
- `./scripts/smoke.sh` exercises the documented end-to-end path against a running `npm run dev`.
- Use `npm run deploy` only for an explicitly authorized deployment.

## Worker constraints

- Use ESM imports with explicit `.js` extensions.
- Bindings are `CDN_BUCKET`, `CDN_ANALYTICS` (Workers Analytics Engine), `UPLOAD_PASSWORD`, `APP_TOKENS`, `GITHUB_TOKEN`, `GITHUB_ALLOWED_REPOS`, `ENVIRONMENT`, `PUBLIC_ORIGIN`, `ADMIN_ORIGIN`, `LIVE_EDGE_MAX_AGE`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ADMIN_OWNERS`, `CF_ZONE_ID`, `CF_ACCOUNT_ID`, `CF_ANALYTICS_TOKEN`, and optional `R2_ANALYTICS_COUNTERS`.
- `/admin` and `/admin/api/*` are isolated on `ADMIN_ORIGIN` (`https://cdn-admin.designxdevelop.com` in production; same-origin when `ENVIRONMENT=development` or `ADMIN_ORIGIN` is unset). Public assets are never served on the admin origin, and `/admin/api/*` is refused on the public origin. Every admin request must pass `verifyAccess` (`src/services/access.js`), writes must pass the Origin and `X-DXD-Admin` check, and no bucket token may ever be sent to the browser or read from a URL. The one exception is a new app token, shown once to the owner who creates it. See `docs/admin-panel.md`.
- Versions (`_cdn/versions/`), the activity log (`_cdn/activity/`) and panel-made app tokens (`_cdn/tokens/`) live in the bucket under the reserved `_cdn/` prefix. Write them only through `src/services/history.js` and `src/services/tokens.js`; a nightly cron (`scheduled` in `src/index.js`) expires the first two. Whole-bucket listings must jump past `_cdn/` via `listNonReservedObjects` (`src/utils/r2.js`) because `'_'` sorts before `'a'`.
- Public asset telemetry writes to Workers Analytics Engine (`CDN_ANALYTICS` via `src/services/analytics.js`) with zero R2 write cost. Legacy R2 counters (`_cdn/analytics/`, `analytics/`) are still read for compatibility and only written when `R2_ANALYTICS_COUNTERS=true` or `CDN_ANALYTICS` is unbound.
- Keep Objects API semantics in `docs/api-objects.md`: public GET honors stored Content-Type and per-object cache control, existing immutable objects cannot be overwritten (even by a mutable PUT), and browsers always revalidate live objects. Whether Cloudflare keeps an edge copy of a live object is `LIVE_EDGE_MAX_AGE` (`0` means none); every live write purges that key's cache tag. Client Workers bind `CdnObjects`; see `docs/connect-a-worker.md`.
- Enforce token prefix and operation scopes in `src/services/objects.js`, never in a handler, so the HTTP API and the `CdnObjects` RPC entrypoint cannot drift apart.
- `api/`, `admin/`, `_cdn/`, `analytics/`, and `gh/` (plus exact top-level roots like `admin`, `api`, `_cdn`, `convert`, `speed-test`) are reserved platform prefixes: not writable through the Objects API, never served on the public path (including percent-encoded or `/gh/` paths).
- The GitHub proxy lives under `/gh/` and serves public repos only: `GITHUB_TOKEN` is for release and commit lookups, never for fetching files. Every other public path is an R2 object key, and nothing may infer a route from the shape of a key.

## Local verification

- Wrangler provides a local `CDN_BUCKET` emulator. Keep local state under the ignored `.wrangler/` directory and do not use `--remote` for local testing.
- Put `UPLOAD_PASSWORD` in ignored `.dev.vars`; protected routes and Objects writes return 401 without it. To open `/admin` locally, also add `ENVIRONMENT=development`, `ADMIN_DEV_EMAIL=you@example.com` and `ADMIN_OWNERS=you@example.com` there. Add an `APP_TOKENS` line there to exercise scoped tokens (`node scripts/mint-app-token.mjs` prints the entry). `GITHUB_TOKEN` is only required for the GitHub proxy path.
- Run local development and exercise the affected endpoint. A useful Objects smoke path is authenticated PUT, authenticated API GET, public object GET (including ETag/304 behavior), then the admin panel.
- Workers Caching has no local implementation: `cache.purge()` is absent under `wrangler dev` and in tests, so purge-on-write can only be confirmed against a deployed Worker.
