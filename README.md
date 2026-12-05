# CF Notification Manager

A self-hosted notification API on Cloudflare Workers. You publish notifications to **channels** with an API key; websites, apps, WordPress plugins and AI agents read them without credentials and stay in sync with one efficient request.

Runs entirely on a free Cloudflare account, without a domain.

- **Real time:** a WebSocket at `/ws` pushes every change the moment it happens. A client stays connected all day for a handful of requests, and the admin panel uses it too.
- **Incremental sync:** `GET /feed?channels=a,b&since=<cursor>` returns only what changed across up to 50 channels in a single request.
- **Strongly consistent storage:** a SQLite-backed Durable Object with exact counters, stable pagination and automatic expiry.
- **Safe content:** HTML bodies are sanitized on the server, and every notification also carries a plain-text `bodyText`.
- **Admin panel** at `/admin/`, with expiring sessions, a login lockout, a strict CSP and no CDN dependencies.
- **Docs for people and agents**: `/docs/`, `/openapi.json`, `/llms.txt` and `/llms-full.txt`. All are static files, so they cost no requests.
- **Idempotent publishing** with an `Idempotency-Key` header, so retries never create duplicates.
- **SDKs for eight platforms**: JavaScript/TypeScript, Dart/Flutter, Kotlin, Python, Go, Rust, PHP and WordPress. Each has a sync helper that follows the efficient-polling rules for you, and all of them are tested end to end in CI.

📖 **Full documentation:** [`docs/guide.md`](docs/guide.md). Your deployment also serves it at `https://<your-worker>.workers.dev/docs/`.

## Quick look

```bash
# Publish (needs your API key)
curl -X POST https://<your-worker>.workers.dev/notify \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-1042" \
  -d '{"channel": "my-shop", "title": "New order", "body": "Order #1042 was placed", "format": "text", "type": "success"}'

# Read and sync (public)
curl "https://<your-worker>.workers.dev/feed?channels=my-shop"
curl "https://<your-worker>.workers.dev/feed?channels=my-shop&since=<meta.cursor>"
```

## Deploy

### From GitHub, no computer needed

1. Fork this repository.
2. In the Cloudflare dashboard, open **Workers & Pages** once so your `workers.dev` subdomain exists.
3. Create an API token from the **Edit Cloudflare Workers** template, and copy your **Account ID**.
4. In your fork, go to **Settings → Secrets and variables → Actions** and add these repository secrets:

   | Secret | Value |
   |--------|-------|
   | `CLOUDFLARE_API_TOKEN` | The token from step 3 |
   | `CLOUDFLARE_ACCOUNT_ID` | Your account ID |
   | `UI_PASSWORD` | Admin panel password, 8 or more characters |
   | `API_KEY` | A long random string for publishing |

5. Open **Actions → Deploy → Run workflow**. After that, every push to `main` tests and deploys automatically.

### From a computer

```bash
npm ci
npx wrangler login
npx wrangler secret put UI_PASSWORD
npx wrangler secret put API_KEY
npm run deploy
```

Settings such as TTLs, limits, the poll interval and CORS live in `wrangler.jsonc` under `vars`. See the [configuration table](docs/guide.md#deploying-your-own-copy).

## Develop

```bash
npm ci
cp .dev.vars.example .dev.vars   # local secrets
npm run build                    # admin CSS, vendor files, docs
npm run dev                      # http://localhost:8787
npm test                         # Vitest inside the Workers runtime
npm run check                    # build + typecheck + tests
sdk/e2e/run.sh                   # every SDK against a local Worker
```

| Path | Contents |
|------|----------|
| `src/index.ts` | Hono app: middleware, CORS, rate limiting, routes, errors |
| `src/hub.ts` | `NotificationHub` Durable Object (SQLite schema, feed, sessions, expiry) |
| `src/routes/` | HTTP handlers |
| `src/lib/` | Validation, HTML sanitizer, auth, cursors, helpers |
| `public/` | Static files: landing page, admin panel, `_headers` |
| `docs/` | `guide.md`, `openapi.mjs` and `llms.txt`, the sources of the online docs |
| `scripts/` | Build steps for docs and vendor files |
| `test/` | Test suite |
| `sdk/` | Client SDKs: JavaScript/TypeScript, Dart/Flutter, Kotlin, Python, Go, Rust, PHP, WordPress (see [`sdk/README.md`](sdk/README.md)) |

## Upgrading from version 1

Version 2 replaces Workers KV with a Durable Object and changes a few behaviours, including tokens, `/broadcast` and the admin path. Data stored in KV is not migrated. See [Changes in version 2](docs/guide.md#changes-in-version-2).

## License

MIT
