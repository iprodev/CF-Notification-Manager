# CF Notification Manager

A self-hosted notification API on Cloudflare Workers. You publish notifications to **channels** with an API key; websites, apps, WordPress plugins and AI agents read public channels without credentials (private ones with a read-only key) and stay in sync with one efficient request.

Runs entirely on a free Cloudflare account, without a domain.

- **Real time:** a WebSocket at `/ws` pushes every change the moment it happens. A client stays connected all day for a handful of requests, and the admin panel uses it too.
- **Push notifications:** every new notification can reach browsers and phones through Web Push (a ready-made subscribe page, a service worker and an SDK helper; VAPID keys are created for you), native Android, iOS and Flutter apps through Firebase Cloud Messaging, and Telegram chats through your own bot. Delivery is batched to stay within the free plan.
- **Webhooks:** new notifications posted to Discord, Slack or your own server (signed JSON), with retries and automatic shut-off for dead endpoints.
- **Delivery reports:** for each notification, how many messages were sent, failed, dropped or opened, per transport.
- **Templates and scheduling:** reusable messages with `{{variables}}`, and notifications sent later or every hour, day, week or month, in your time zone.
- **Incremental sync:** `GET /feed?channels=a,b&since=<cursor>` returns only what changed across up to 50 channels in a single request.
- **Access control:** public or private channels, and scoped API keys (`read`, `publish`, `manage`, limited to channel patterns, with optional expiry) that you can revoke at any time. Ship apps a read-only key and keep the master key on your server.
- **Strongly consistent storage:** a SQLite-backed Durable Object with exact counters, stable pagination and automatic expiry.
- **Safe content:** HTML bodies are sanitized on the server, and every notification also carries a plain-text `bodyText`.
- **Admin panel** at `/admin/`, installable on a phone's Home Screen, with push on your own device, Telegram links, webhooks, delivery reports, API key management, channel visibility, expiring sessions, a login lockout, a strict CSP and no CDN dependencies.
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

# Read and sync (public channel)
curl "https://<your-worker>.workers.dev/feed?channels=my-shop"
curl "https://<your-worker>.workers.dev/feed?channels=my-shop&since=<meta.cursor>"

# A read-only key for an app, then read a private channel with it
curl -X POST https://<your-worker>.workers.dev/keys \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"name": "Android app", "scopes": ["read"], "channels": ["team-*"]}'
curl -H "Authorization: Bearer nmk_…" "https://<your-worker>.workers.dev/feed?channels=team-alerts"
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
   | `TELEGRAM_BOT_TOKEN` | Optional: a bot token from @BotFather, for Telegram delivery |
   | `FCM_SERVICE_ACCOUNT` | Optional: the Firebase service account JSON, for native app push |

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
| `src/hub.ts` | `NotificationHub` Durable Object (SQLite schema, feed, sessions, keys, visibility, expiry) |
| `src/routes/` | HTTP handlers |
| `src/push/` | Web Push (VAPID, RFC 8291 encryption), FCM, Telegram, webhooks, batched delivery and delivery reports |
| `src/templates.ts`, `src/schedule.ts` | Template rendering; recurrence with time zones |
| `src/lib/` | Validation, HTML sanitizer, auth, cursors, helpers |
| `public/` | Static files: landing page, admin panel, subscribe page, icons, `_headers` |
| `docs/` | `guide.md`, `openapi.mjs` and `llms.txt`, the sources of the online docs |
| `scripts/` | Build steps for docs and vendor files |
| `test/` | Test suite |
| `sdk/` | Client SDKs: JavaScript/TypeScript, Dart/Flutter, Kotlin, Python, Go, Rust, PHP, WordPress (see [`sdk/README.md`](sdk/README.md)) |

### Releases

Each version has a [GitHub release](https://github.com/iprodev/CF-Notification-Manager/releases) with every SDK as a zip file, `openapi.json`, `llms-full.txt` and checksums. To publish one, add a section for the new version to [`CHANGELOG.md`](CHANGELOG.md) and raise `version` in `package.json` (and in the SDKs). When that reaches `main`, the Release workflow tags the commit and publishes the release with the changelog section as its notes. **Actions → Release → Run workflow** does the same by hand, also for an older commit.

## Upgrading from version 1

Version 2 replaces Workers KV with a Durable Object and changes a few behaviours, including tokens, `/broadcast` and the admin path. Data stored in KV is not migrated. See [Changes in version 2](docs/guide.md#changes-in-version-2).

## License

MIT
