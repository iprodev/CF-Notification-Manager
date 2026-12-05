# Changelog

Every release on GitHub takes its notes from the section of this file with the same version. The first line of a section is the release title.

## [2.4.1] - 2026-12-05

Telegram and webhook rate limits

### Fixed

- **Telegram:** the bot now stays within Telegram's limits: at most 25 messages per second in total, one per second per chat, and 20 per minute per group or channel (one every 3 seconds while messages wait). Before, a batch could send up to 40 messages in a second and bursts to one group were not limited, so Telegram answered `429` and messages could fail.
- **Webhooks:** at most 5 messages per 2 seconds and 30 per minute to a Discord webhook, and one per second to a Slack webhook.
- Messages over a limit wait in the queue for their turn and keep their order. A `429` pauses the bot or webhook for as long as the service asks and no longer uses up one of the 5 attempts.
- The delivery report counts waiting messages as `retrying`.

## [2.4.0] - 2026-12-05

Webhooks and delivery reports

### Added

- **Webhooks** to Discord, Slack and your own server: `GET`/`POST /webhooks`, `GET`/`PATCH`/`DELETE /webhooks/:id`, `POST /webhooks/:id/test` (master key or panel session). Each webhook can be limited to channel patterns and notification types.
  - Discord gets an embed in the type's colour and Slack gets blocks. Mentions such as `@everyone` are never triggered, and markdown in the body is escaped.
  - `json` webhooks get the whole notification, signed: `X-Webhook-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>` with `X-Webhook-Timestamp`. `rotateSecret` makes a new secret.
  - Rate limits honour `Retry-After`, and errors are retried. A deleted webhook is turned off at once, and any webhook is turned off after 20 rejected messages in a row.
- **Delivery reports:** `GET /notifications/:channel/:id/delivery` shows messages sent, failed, removed (device gone) and waiting for a retry, and opens, for Web Push, FCM, Telegram, webhooks and inbox.
- **Opens:** `POST /notifications/:channel/:id/opened` (`source`: `webpush`, `fcm` or `inbox`). The service worker reports notification clicks; register it with `&opens=0` to turn that off.
- `GET /push/stats` includes webhook counts.
- Admin panel: **Menu → Webhooks**, and a delivery report on every notification.
- SDKs: `getDelivery`, `reportOpened`, webhook management and `verifyWebhook` in JavaScript, Python, Go, PHP, Dart, Kotlin and Rust.

## [2.3.0] - 2026-12-05

Native app push, templates and scheduled notifications

### Added

- **Native app push (FCM HTTP v1)** for Android, iOS and Flutter. Apps register with `POST /push/devices` and remove themselves with `POST /push/devices/unregister`. The server needs the optional secret `FCM_SERVICE_ACCOUNT`. Dead tokens are removed, and busy or failing sends are retried.
- **Templates:** `PUT`/`GET`/`DELETE /templates/:name` with `{{name}}` and `{{name|fallback}}` placeholders. `/notify`, `/broadcast` and `/scheduled` accept `template` + `vars`.
- **Scheduled and recurring notifications:** `POST`/`GET /scheduled` and `GET`/`DELETE /scheduled/:id`. A notification can be sent once, or every N hours, days, weeks or months. Repeats follow an IANA time zone, take a count or an end date, and handle daylight-saving time and short months.
- Admin panel: a **Menu** with Scheduled and Templates pages, and templates and **Later** in the Send dialog.
- SDKs: templates and scheduling in every SDK except WordPress; `registerDevice` in JavaScript, Dart and Kotlin.

### Changed

- `title` and `body` are optional on `/notify` and `/broadcast` when a template is given.

### Fixed

- Admin panel: the rich-text editors sometimes lost edits, and the first typed character could jump to the end.

## [2.2.0] - 2026-12-05

Web Push and Telegram

### Added

- **Web Push** to browsers and phones, with only WebCrypto: VAPID keys are created automatically and payloads use RFC 8291 encryption. Endpoints: `GET /push/config`, `POST /push/subscriptions`, `POST /push/unsubscribe` and `GET /push/stats`.
- A public subscribe page at `/subscribe/`, the service worker `push-sw.js`, and `subscribePush()` in the JavaScript SDK.
- **Telegram:** owner links (`/telegram/subscriptions`) that also work for private channels, bot commands for readers (`/subscribe`, `/unsubscribe`, `/list`, `/stop`, `/id`) and `POST /telegram/setup`.
- Delivery is batched to stay within the free plan's per-request limits.
- The admin panel has a **Push** page and can be added to the Home Screen.
- Settings `PUSH_CONTACT`, `MAX_PUSH_SUBSCRIPTIONS`, `PUSH_ALLOWED_HOSTS`, and the optional secret `TELEGRAM_BOT_TOKEN`.

## [2.1.0] - 2026-12-05

Private channels and scoped API keys

### Added

- **Private channels** (`visibility`): set them on `POST /channels` or change them with `PATCH /channels/:channel`. `DEFAULT_CHANNEL_VISIBILITY` applies to new channels.
- **Scoped API keys:** `read`, `publish` and `manage`, limited to channel patterns, with optional expiry and revocable at any time. Endpoints: `GET`/`POST /keys` and `DELETE /keys/:id`. The panel has a **Keys** page.
- Read endpoints accept a token in the header or as `?token=`. `GET /auth/session` returns a token's scopes and channels.
- New error `403 FORBIDDEN`. `cleared` entries can have the reason `access_revoked`, and `meta.missing` also lists private channels you cannot read.

### Changed

- An invalid token on a read endpoint now gets `401` instead of being ignored.
- Existing deployments keep working: every existing channel stays public.

## [2.0.0] - 2026-12-05

Durable Object storage, incremental sync, real time and new SDKs

### Added

- `GET /feed`: incremental sync of up to 50 channels in one request, with a cursor, `pollAfter` and `hasMore`.
- `/ws`: a WebSocket that sends catch-up pages, then every change as it happens.
- Idempotent publishing with `Idempotency-Key`.
- Online documentation at `/docs/`, plus `/openapi.json`, `/llms.txt` and `/llms-full.txt`.
- SDKs with a FeedSync helper: JavaScript, Python, Go, PHP and WordPress, and new ones for Dart/Flutter, Kotlin and Rust.
- A GitHub Actions workflow that tests and deploys, without a domain.

### Changed

- Storage moved from Workers KV to a SQLite-backed Durable Object: exact counters, stable pagination and automatic expiry. Data stored in KV by version 1 is not migrated.
- The admin panel moved to `/admin/` and uses random, expiring session tokens. `UI_PATH` was removed.
- `POST /broadcast` needs `channels` or `"all": true`.
- `ttl` must be at least 60 seconds.
- Validation errors are `400` with `details`, and unknown fields are rejected.
- Notifications gained `bodyText`, `updatedAt` and an optional `url`. The body limit grew to 10,000 characters.
- List cursors have a new format.

### Security

- HTML bodies are sanitized on the server.
- A strict CSP for the panel, and a login lockout after failed attempts.
- Constant-time secret checks.

## [1.0.0] - 2026-02-24

First release.
