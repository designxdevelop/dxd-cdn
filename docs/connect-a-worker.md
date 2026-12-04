# Connecting apps and Workers to DXD CDN

DXD CDN is the shared object store for Design X Develop: Studio widgets, client marketing scripts, and anything a client Worker needs to host at a stable URL.

Heard homepage personalization (`heard-visitor-personalization` / `heard-edge`) is the reference integration:

- **Worker** (`heard.designxdevelop.com`) — APIs, config, kill switches
- **CDN** (`cdn.designxdevelop.com/heard/hp/prod/…`) — browser embed JS
- Deploying the Heard repo publishes embeds via the Objects API. You never redeploy `dxd-cdn` for a script change.

Use the same split for new client Workers.

## Key layout

```text
{client}/{project}/{env}/…
```

| Key | Who |
| --- | --- |
| `heard/hp/prod/personalization.js` | Heard embed (live pointer) |
| `heard/hp/prod/personalization.{hash}.js` | Immutable snapshot |
| `dxd-studio/countdown/prod/widgets/{id}/config.json` | Studio live config |
| `acme/site/prod/hero.webp` | Client static asset |

Keep one `{client}` prefix per customer so projects cannot collide.

## 1. Publish from Node / CI (Heard pattern)

Any DXD repo can depend on `@dxd/cdn` and publish on deploy.

```ts
import { createHash } from 'node:crypto';
import {
  DEFAULT_CDN_ORIGIN,
  DxdCdnClient,
  joinKey,
} from '@dxd/cdn';

const cdn = new DxdCdnClient({
  origin: process.env.DXD_CDN_ORIGIN || DEFAULT_CDN_ORIGIN,
  uploadPassword: process.env.DXD_CDN_UPLOAD_PASSWORD!,
});

const body = readFileSync('dist/personalization.js');
const hash = createHash('sha256').update(body).digest('hex').slice(0, 12);

await cdn.publishHashedAsset({
  prefix: joinKey('heard', 'hp', 'prod'),
  liveName: 'personalization.js',
  hash,
  body,
  contentType: 'application/javascript; charset=utf-8',
});
```

Webflow / client sites keep a **stable** script tag:

```html
<script src="https://cdn.designxdevelop.com/heard/hp/prod/personalization.js" async></script>
```

Live keys send `Cache-Control: public, max-age=0, must-revalidate` to browsers, so visitors revalidate on the next page load with no hard refresh and no `?v=` on the embed. At Cloudflare's edge, live keys are cached for `LIVE_EDGE_MAX_AGE` seconds (`3600` in production) and purged immediately on every write through the Objects API or `CdnObjects`. Hashed snapshots stay `immutable` for rollback and cannot be overwritten.

After this Worker is deployed, **republish existing live keys** (Heard `personalization.js`, Studio `config.json`, etc.). Overwriting R2 updates new visitors. Browsers that already stored the URL as `immutable` will not recheck — those clients need a new hashed/versioned URL or an explicit cache purge.

### Secrets

| Variable | Where |
| --- | --- |
| `DXD_CDN_UPLOAD_PASSWORD` | `.dev.vars` locally; GitHub Actions secret in CI |
| `DXD_CDN_ORIGIN` | Optional. Defaults to `https://cdn.designxdevelop.com` |

Give the app its **own scoped token**, not the operator secret. Mint one in the
`dxd-cdn` repo and put it in the app's CI secret under the same variable name:

```bash
node scripts/mint-app-token.mjs --app heard --prefixes heard/ --ops put,get
```

A scoped token can only write under its own prefixes, so a bug or a leak in one
app cannot overwrite or delete another's files. `UPLOAD_PASSWORD` can reach the
whole bucket and belongs only where you do operator work. Details and the
`APP_TOKENS` format: [api-objects.md](./api-objects.md#scoped-app-tokens).

Do not give client repos R2 API tokens. The Objects API is the write path; rclone/S3 bypasses per-object cache metadata.

Until `@dxd/cdn` is on a registry:

```json
"@dxd/cdn": "file:../dxd-cdn/packages/client"
```

## 2. Bind a client Worker (no password on the Worker)

Same Cloudflare account as `dxd-cdn`. The Worker talks to CDN over a [service binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/) — nothing goes over the public internet, and `UPLOAD_PASSWORD` does not live in the client Worker.

**dxd-cdn** already exports `CdnObjects`.

`CdnObjects.putObject()` / `getObjectMeta()` run as the operator and can reach
**every** key in the bucket — only bind Workers you trust that much. A Worker
that should stay inside its own prefix calls `scope(token)` first with its own
`APP_TOKENS` token and works through the handle it returns.

**Client Worker `wrangler.toml`:**

```toml
[[services]]
binding = "DXD_CDN"
service = "dxd-cdn"
entrypoint = "CdnObjects"
```

```js
export default {
	async fetch(request, env) {
		const published = await env.DXD_CDN.putObject({
			key: 'heard/hp/prod/config.json',
			body: JSON.stringify({ ok: true }),
			contentType: 'application/json',
			// omit cacheControl → live/revalidate default
		});
		return Response.json(published);
	},
};
```

```js
const meta = await env.DXD_CDN.getObjectMeta('heard/hp/prod/config.json');
const removed = await env.DXD_CDN.deleteObject('heard/hp/prod/old.json');
```

Listing is one R2 page at a time; keep going while `truncated` is `true`:

```js
let cursor;
do {
	const page = await env.DXD_CDN.listObjects({ prefix: 'heard/hp/prod/', cursor });
	for (const object of page.objects) console.log(object.key, object.cacheControl);
	cursor = page.cursor;
} while (cursor);
```

### Scoped binding (prefix-limited)

Put the app's token in the **client** Worker's secrets and narrow the binding at
the start of each request. Writes outside the token's prefixes throw instead of
succeeding:

```js
export default {
	async fetch(request, env) {
		const cdn = await env.DXD_CDN.scope(env.DXD_CDN_APP_TOKEN);
		await cdn.putObject({
			key: 'heard/hp/prod/config.json',
			body: JSON.stringify({ ok: true }),
			contentType: 'application/json',
		});
		return new Response('published');
	},
};
```

`scope()` throws `Unknown app token` if the token is not in `APP_TOKENS`, and the
handle it returns reports its own limits via `cdn.scope`. It carries the same
four methods — `putObject`, `getObjectMeta`, `deleteObject`, `listObjects` — each
limited to that token's prefixes and ops. `listObjects()` with no `prefix` means
"my prefix" for a single-prefix token.

Public browsers still `GET https://cdn.designxdevelop.com/{key}` — they never call the RPC.

Use this when a Worker **generates** an asset at runtime (rendered HTML, per-tenant JSON). Keep using `@dxd/cdn` from Node when the file exists at build time (Heard embeds).

## 3. Read from the browser

Public GET, no auth:

```text
https://cdn.designxdevelop.com/{key}
```

CORS is `*`. Mutable files revalidate; hashed files are cached for a year.

## Cache in one sentence

| Object | Browser | Cloudflare |
| --- | --- | --- |
| Live pointer (`personalization.js`, `config.json`, `/upload` files) | Revalidate every navigation (`max-age=0, must-revalidate`) | `LIVE_EDGE_MAX_AGE` seconds, `3600` in production |
| Hashed / versioned (`*.abc123.js`, GitHub `/gh/:repo/:version/:file`) | 1 year `immutable` | 1 year `immutable` |

Overwrite the live key and the next navigation sees the new bytes (or a `304` if nothing changed).

Workers Caching is enabled, so immutable snapshots and live keys both get a real
edge copy and request collapsing. Every live write purges that key's own cache
tag, which is what keeps a publish visible immediately.

Because the edge now holds live keys, **write them through this binding or
`PUT /api/objects`** — a direct `wrangler r2 object put` skips the purge and the
old body survives for up to an hour. See
[api-objects.md](./api-objects.md#writing-a-live-key-outside-this-api).

See [api-objects.md](./api-objects.md) for headers and the HTTP contract.
