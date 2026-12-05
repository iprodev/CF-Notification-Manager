# Notification Manager API

A self-hosted notification service that runs on Cloudflare Workers. You publish notifications to **channels** with an API key. Websites, apps, WordPress plugins, scripts and AI agents read public channels without credentials, read private channels with a read-only key, and keep in sync with a single efficient request. New notifications can also be **pushed** to browsers and phones (Web Push), native apps (FCM) and **Telegram** chats, posted to **Discord, Slack or your own server** (webhooks), sent **later or on a repeating schedule**, and built from **templates** with variables. Each notification has a **delivery report**: how many messages went out, failed or were opened.

- **Base URL:** `{BASE_URL}` — every path below is relative to it.
- **Machine-readable:** [`/openapi.json`](/openapi.json) (OpenAPI 3.1), [`/llms.txt`](/llms.txt) and [`/llms-full.txt`](/llms-full.txt).
- **Admin panel:** [`/admin/`](/admin/)
- **Subscribe page:** [`/subscribe/?channels=…`](/subscribe/) — readers turn on push notifications for channels.

## Concepts

| Term | Meaning |
|------|---------|
| Channel | A named stream of notifications, for example `my-shop` or `server-alerts`. Names use lowercase letters, digits and hyphens (1–64 characters). A channel is created automatically the first time you send to it. |
| Notification | A message with a `title`, an HTML `body`, a plain-text `bodyText`, a `type` (`info`, `success`, `warning`, `error`), an optional `url` and an optional JSON `data` object. |
| TTL | Every notification expires. The default is 7 days; the minimum is 60 seconds; the maximum is 30 days (configurable). Expired notifications disappear from all responses. |
| Feed cursor | A number returned by `GET /feed`. Send it back as `since` to receive only what changed. |
| Visibility | A **public** channel can be read by anyone who knows its name. A **private** channel can only be read with a key that has read access to it. |
| Push | Delivery of each new notification to subscribed browsers (Web Push), native apps (FCM) and Telegram chats, even when no app is open. |
| Template | Stored title, body, link and type with `{{variables}}`, filled in when sending. |
| Scheduled notification | A notification published later, once or every hour, day, week or month. |
| Webhook | A Discord, Slack or HTTPS address that receives every new notification on matching channels. |
| Delivery report | Per notification: messages sent, failed, removed (device gone) and waiting for a retry per transport, and how often it was opened. |
| Scoped key | A key (`nmk_…`) you create for one app or server, limited to some permissions (`read`, `publish`, `manage`) and some channels. Revocable at any time. |

**Who can do what:** reading a public channel needs no token. Reading a private channel and everything that changes data needs `Authorization: Bearer <token>`. See [Access control](#access-control).

## Quick start

**1. Send a notification** (needs your API key):

```bash
curl -X POST {BASE_URL}/notify \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"channel": "my-shop", "title": "New order", "body": "Order #1042 was placed", "type": "success"}'
```

**2. Read it** (no key needed for a public channel):

```bash
curl "{BASE_URL}/feed?channels=my-shop"
```

**3. Keep in sync** by sending back `meta.cursor` as `since`, no more often than `meta.pollAfter` seconds:

```bash
curl "{BASE_URL}/feed?channels=my-shop&since=42"
```

That is all most clients need. The rest of this page explains each part in detail.

## Authentication

Send a token in the `Authorization` header: `Authorization: Bearer <token>`. Three kinds of token work:

- **Master API key** — the `API_KEY` secret of the deployment (at least 8 characters). It can do everything, including creating other keys. Keep it on your own servers. It never expires; rotate it with `wrangler secret put API_KEY`.
- **Scoped key** — starts with `nmk_`. Created with `POST /keys` or in the admin panel, limited to some [scopes](#scopes) and channels, optionally with an expiry, and revocable at any time. Give each app, site or server its own.
- **Session token** — returned by `POST /auth/login` with the panel username and password. It starts with `nms_`, expires after 12 hours by default and can be revoked with `POST /auth/logout`. The admin panel uses this; it can do everything the master key can.

`GET /auth/session` describes any valid token: who it belongs to, its scopes and its channels.

```bash
curl -X POST {BASE_URL}/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username": "admin", "password": "your-password"}'
# → {"success":true,"data":{"token":"nms_…","expiresAt":1767225600000}}
```

Login is protected against guessing: after 5 wrong attempts from one IP address within 15 minutes, that address is locked for 15 minutes and gets `429` with a `Retry-After` header. If `UI_PASSWORD` is missing or shorter than 8 characters, login is disabled and returns `503 NOT_CONFIGURED`.

## Access control

### Private channels

Every channel is **public** or **private**. Anyone who knows a public channel's name can read it. A private channel behaves exactly as if it did not exist for readers without access: `/feed` and the WebSocket list it in `meta.missing`, and `GET /notifications/:channel` answers `404`. Readers with access see it normally.

New channels get the visibility in `DEFAULT_CHANNEL_VISIBILITY` (`public` unless you change it). Choose it when creating a channel, or change it later:

```bash
curl -X POST {BASE_URL}/channels -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"name": "team-alerts", "visibility": "private"}'

curl -X PATCH {BASE_URL}/channels/team-alerts -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"visibility": "public"}'
```

Changing visibility takes effect immediately, also for clients that are already connected:

- **Public → private:** open WebSockets without access receive a `cleared` entry with `reason: "access_revoked"`, and `/feed` lists the channel in `meta.missing`. Clients should drop what they hold for that channel (the SDKs do).
- **Private → public:** readers that could not see the channel receive its current notifications on their next `/feed` call or WebSocket message.

`POST /channels` never changes an existing channel; use `PATCH` for that.

### Scopes

A scoped key has one or more scopes and a list of channel patterns:

| Scope | Allows |
|-------|--------|
| `read` | Reading private channels that match the key's patterns (`/feed`, `/ws`, `GET /notifications/…`). Public channels need no key at all. |
| `publish` | `POST /notify`, `POST /broadcast`, editing and deleting notifications in matching channels. |
| `manage` | Listing (only matching channels), creating, clearing and deleting channels, changing visibility. Also reads matching private channels. |

Channel patterns are exact names (`my-shop`), prefixes ending in `*` (`user-*` matches `user-42`) or `*` for every channel. A request outside the key's scopes or channels gets `403 FORBIDDEN`. `POST /broadcast` with `"all": true` sends to every existing channel the key may publish to. Only the master API key and panel sessions can manage keys.

### Creating and revoking keys

In the admin panel, open **Keys**. Or with the API:

```bash
curl -X POST {BASE_URL}/keys -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"name": "Android app", "scopes": ["read"], "channels": ["user-*"], "expiresInDays": 365}'
# → {"success":true,"data":{"key":{"id":"key_…","hint":"x7Qa", …},"token":"nmk_…"}}
```

The `token` is shown **only once**; the server stores only its hash. `GET /keys` lists keys (never their tokens) with `lastUsedAt` and `revokedAt`. `DELETE /keys/:id` revokes a key:

- Reads with it fail at once (`401`), and its open WebSockets are closed with code `4001`.
- Writes may keep working for up to 60 seconds on Worker instances that recently checked the key.

### Reading with a key

Send the key like any other token: `Authorization: Bearer nmk_…`. Browsers cannot set headers on WebSockets, so `/ws` (and the other read endpoints) also accept `?token=nmk_…`. Prefer the header wherever you can, because URLs can end up in logs.

A read request with an invalid, expired or revoked token gets `401` — it is not treated as anonymous, so a broken key is noticed instead of silently showing only public channels.

### Recommendations

- **Never ship the master key or a `publish`/`manage` key in an app, web page or plugin.** Anything shipped to users can be extracted. Ship a key with only `read`, limited to the channels the app needs, and publish from your server.
- Give every app, site and server its own key so you can revoke one without affecting the others, and set `expiresInDays` for keys that should not live forever.
- Use private channels for anything that should not be public, and still never put passwords or other secrets in a notification.

## Sending notifications

### POST /notify — one channel

```json
{
  "channel": "my-shop",
  "title": "New order",
  "body": "<p>Order <b>#1042</b> was placed</p>",
  "type": "success",
  "url": "https://shop.example.com/admin/orders/1042",
  "data": { "orderId": 1042, "total": 49.9 },
  "ttl": 86400
}
```

| Field | Required | Rules |
|-------|----------|-------|
| `channel` | yes | Channel name. Created automatically if it does not exist. |
| `title` | yes | 1–255 characters (trimmed). |
| `body` | yes | Up to 10,000 characters. HTML by default; see `format`. |
| `format` | no | `html` (default) or `text`. With `text` the body is escaped and line breaks are kept — the safest choice for agents and scripts. |
| `type` | no | `info` (default), `success`, `warning` or `error`. |
| `url` | no | Absolute `http(s)` link the client can open. |
| `data` | no | Any JSON object up to 8 KB, returned unchanged. |
| `ttl` | no | Lifetime in seconds, at least 60. Values above the maximum are lowered to the maximum. |

Unknown fields are rejected with `400`, so typos never pass silently. The response is `201` with the stored [notification](#data-model).

#### HTML is sanitized on the server

The server keeps a safe subset of HTML and removes everything else before storing it:

- **Kept:** `p br b strong i em u s del ins mark small sub sup code pre blockquote h1–h6 hr ul ol li span a img`.
- **Links:** `http`, `https`, `mailto`, `tel` and same-site paths (`/…`, `#…`, `?…`). Every link gets `rel="noopener noreferrer nofollow"`; `target="_blank"` is the only allowed target.
- **Images:** `http(s)` URLs only.
- **Attributes:** `dir` (`ltr`, `rtl`, `auto`), `lang`, and Quill editor classes (`ql-…`). Event handlers, `style` and everything else are removed.
- **Removed with their content:** `script`, `style`, `iframe`, `svg`, forms and similar elements. Comments are removed too.

Every notification also has `bodyText`, a plain-text version for push messages, terminals, SMS and screen readers. A body with no visible text left after sanitizing is rejected with `400`.

#### Safe retries with Idempotency-Key

Add an `Idempotency-Key` header (1–128 printable characters, for example a UUID or your own event ID) to make retries safe. Repeating the same request with the same key within 24 hours returns the original notification with status `200` and the header `Idempotency-Replayed: true` instead of sending a duplicate. Reusing a key with a different body returns `409 IDEMPOTENCY_CONFLICT`.

```bash
curl -X POST {BASE_URL}/notify \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-1042-created" \
  -d '{"channel": "my-shop", "title": "New order", "body": "Order #1042", "format": "text"}'
```

### POST /broadcast — several channels

Same fields as `/notify`, but instead of `channel` send **either** `channels` (1–50 names; duplicates are ignored) **or** `"all": true` to reach every existing channel. Sending neither is an error, so a missing list can never reach everyone by accident.

```json
{ "channels": ["shop-a", "shop-b"], "title": "Maintenance tonight", "body": "Downtime 02:00–02:30 UTC", "type": "warning" }
```

Response: `{ "sent": 2, "channels": ["shop-a", "shop-b"], "notifications": [{ "channel": "shop-a", "id": "…" }, …] }`.

### Templates

Store content you send often, with `{{placeholders}}`, and fill it in when sending:

```bash
curl -X PUT {BASE_URL}/templates/order-shipped -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"title": "Order {{orderId}} shipped", "body": "Hi {{name|there}}, your order is on its way.", "format": "text", "type": "success", "url": "https://shop.example/orders/{{orderId}}"}'

curl -X POST {BASE_URL}/notify -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"channel": "my-shop", "template": "order-shipped", "vars": {"orderId": 1042}}'
# → title "Order 1042 shipped", body "Hi there, your order is on its way."
```

- `{{name}}` must be given in `vars`; `{{name|fallback}}` uses the fallback when it is not. A missing value is a `400` whose `details` name it (`vars.orderId`).
- Values are HTML-escaped in HTML bodies and URL-encoded in `url`, so they cannot inject markup or break links. The result is sanitized like any other notification.
- Fields sent with the request (`title`, `body`, `type`, `url`, `ttl`, …) override the template's; `data` is merged.
- `vars` also works without a template, for placeholders written directly in `title`, `body` or `url`.
- `/broadcast` and `/scheduled` accept `template` and `vars` too.

| Request | Who | What it does |
|---------|-----|--------------|
| `PUT /templates/:name` | master key, session, or a `manage` key for `*` | Create or replace. Returns the template with the `variables` it uses. |
| `GET /templates`, `GET /templates/:name` | `publish` | List or read templates. |
| `DELETE /templates/:name` | as for `PUT` | Delete one. |

Templates are shared by all channels, which is why changing them needs access to every channel. Edits reach every Worker instance within 30 seconds.

### Scheduled and recurring notifications

`POST /scheduled` publishes a notification later, once or repeatedly. Give `channel`, `channels` or `"all": true`, the content (or a template), `sendAt` and an optional `repeat`:

```bash
curl -X POST {BASE_URL}/scheduled -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"channel": "team", "title": "Stand-up in 10 minutes", "body": "Daily stand-up at 09:30", "format": "text",
       "sendAt": "2026-12-07T09:20:00+01:00",
       "repeat": {"every": "day", "timezone": "Europe/Stockholm", "count": 30}}'
```

| Field | Meaning |
|-------|---------|
| `sendAt` | First send: Unix milliseconds or ISO 8601 with an offset. At most 366 days ahead. |
| `repeat.every` | `hour`, `day`, `week` or `month`. |
| `repeat.interval` | Every N units (default 1): `{"every": "week", "interval": 2}` is every other week. |
| `repeat.timezone` | IANA zone (default `UTC`). Days, weeks and months keep the same local time across daylight saving changes; the 31st becomes the last day of shorter months. |
| `repeat.count` / `repeat.until` | Stop after this many sends, or after this time. Without either, it repeats until cancelled. |

- The content is prepared, and templates filled in, when you schedule. Each send creates a normal notification, so feeds, WebSockets and push all work as usual.
- Notifications are published within about a second of their time. If the deployment was unavailable, missed repeats are skipped and the next one is kept.
- `"all": true` means every channel the caller may publish to at the time of each send.
- A schedule belongs to the key that created it. Revoking that key (or its expiry) cancels the schedule at its next send, and channels the key may no longer publish to are skipped.
- `GET /scheduled` lists pending schedules, next first. A scoped key sees the ones it created and those whose channels it may all publish to. `GET /scheduled/:id` reads one, and `DELETE /scheduled/:id` cancels it with all its repeats. `Idempotency-Key` works as for `/notify`.
- In the admin panel: **+ Send → Later**, and **Menu → Scheduled** to see or cancel them.

## Reading notifications

Public channels need no token. Private channels need a token with read access (see [Access control](#access-control)); without it they behave as if they did not exist. Every read endpoint returns only notifications that have not expired.

| Endpoint | Use it for |
|----------|-----------|
| `GET /ws?channels=a,b&since=…` (WebSocket) | **Live updates** in apps and pages that stay open. One connection replaces all polling; see [Real-time](#real-time-websocket). |
| `GET /feed?channels=a,b&since=…` | **Keeping a client in sync.** One request covers up to 50 channels and returns only what changed. This is the recommended way to poll. |
| `GET /notifications/:channel` | Browsing one channel page by page (newest or oldest first, filter by type). Good for history screens. |
| `GET /notifications/:channel/:id` | Fetching one notification. |

### GET /feed — incremental sync

| Parameter | Default | Meaning |
|-----------|---------|---------|
| `channels` | required | Comma-separated channel names, 1–50. |
| `since` | — | `meta.cursor` from your previous response. Leave it out on the first call. |
| `limit` | 50 | 1–100 changes per response. |

Without `since` you get a **snapshot**: the newest notifications of the requested channels. With `since` you get only **changes**:

```json
{
  "success": true,
  "data": {
    "items":   [ /* notifications created or edited since the cursor, newest first */ ],
    "deleted": [ { "channel": "my-shop", "id": "…", "reason": "deleted" } ],
    "cleared": [ { "channel": "old-shop", "reason": "cleared" } ]
  },
  "meta": { "cursor": "1187", "hasMore": false, "reset": false, "missing": [], "pollAfter": 60 }
}
```

| Field | Meaning |
|-------|---------|
| `data.items` | Notifications that are new or were edited. Replace any copy you hold with the same `id`. |
| `data.deleted` | Notifications that were deleted, expired or pushed out by the per-channel limit (`reason`: `deleted`, `expired`, `evicted`). Remove them. |
| `data.cleared` | Channels that were emptied, deleted or made private (`reason`: `cleared`, `channel_deleted`, `access_revoked`). Remove everything you hold for that channel. |
| `meta.cursor` | Send this as `since` next time. Store it together with your local copy. |
| `meta.hasMore` | `true` when more changes are waiting. Call again right away with the new cursor. |
| `meta.reset` | `true` when your cursor was too old or unknown. `items` then holds a fresh snapshot: drop your local copy and start over from it. |
| `meta.missing` | Requested channels that do not exist (yet), or private channels your token cannot read. Remove anything you hold for them. They appear as soon as they exist and you may read them. |
| `meta.pollAfter` | Seconds to wait before the next call (0 when `hasMore` is true). |

Apply a response in this order: `cleared`, then `deleted`, then `items`. Also drop anything whose `expiresAt` has passed — expired notifications are reported in `deleted` a few minutes after they expire.

### Real-time (WebSocket)

Clients that stay open, such as a web page, a mobile app in the foreground or a dashboard, can receive changes the moment they happen. Connect a WebSocket to:

```
{BASE_URL}/ws?channels=my-shop,server-alerts&since=<cursor>   (use wss:// instead of https://)
```

`channels` and `since` work as in `/feed`. For private channels add `token=<key>` (browsers cannot set headers on WebSockets) or send `Authorization: Bearer <key>` where your client allows it. The server first sends one or more **sync** messages, which are the same pages `/feed` would return. After that it sends a **changes** message whenever something changes:

```json
{"type": "sync",    "data": {"items": [], "deleted": [], "cleared": []}, "meta": {"cursor": "1187", "hasMore": false, "reset": false, "missing": []}}
{"type": "changes", "data": {"items": [ /* new or edited */ ], "deleted": [], "cleared": []}, "meta": {"cursor": "1188"}}
```

- Apply both message types exactly like `/feed`: `cleared`, then `deleted`, then `items`. While a sync message has `hasMore: true`, more sync pages follow.
- Keep the latest `meta.cursor`. After a disconnect, reconnect with `since=<cursor>` and the first sync message will contain everything you missed. Reconnect with exponential backoff (1 s, 2 s, 4 s … up to 60 s, plus some random jitter).
- **Heartbeat:** browsers should send the text `ping` every few minutes; the answer is `pong`. If no `pong` arrives within about 15 seconds, reconnect. Native clients can use protocol-level ping frames instead, which cost nothing.
- Close the socket when the page is hidden or the app goes to the background, and reconnect with the cursor when it comes back.
- Sending anything other than `ping` returns an error message. To change channels, open a new connection.
- Close code `4001` means the token expired, was revoked, or the session logged out. Do not reconnect with the same token.

**Cost:** opening a connection counts as one request. Messages the server sends you are free, and a client that stays connected all day uses only a handful of requests instead of hundreds. Errors: `426 UPGRADE_REQUIRED` for a normal HTTP request, `400` for invalid channels, `401` for an invalid token, `429` when rate-limited and `503 UNAVAILABLE` when too many sockets are open (poll `/feed` instead).

### GET /notifications/:channel — browse one channel

| Parameter | Default | Meaning |
|-----------|---------|---------|
| `limit` | 20 | 1–100 |
| `order` | `desc` | `desc` (newest first) or `asc`. |
| `type` | — | Only `info`, `success`, `warning` or `error`. |
| `cursor` | — | `meta.cursor` from the previous page. Keep the same `order` and `type`. |

Pages are stable: new notifications that arrive while you page do not cause duplicates or gaps. The response is `{ "data": [ …notifications ], "meta": { "count", "cursor", "hasMore" } }`; there is no `cursor` on the last page.

## Push notifications

Every new notification can also be delivered to **browsers** (Web Push: desktop, Android, and iPhone/iPad web apps added to the Home Screen) and to **Telegram** chats. Readers then get it even when no page or app is open. Only new notifications are pushed; edits and deletions are not.

Delivery starts within a second of publishing and runs in batches of up to 40 messages per second. Each batch is one Durable Object request, and the messages themselves do not count as Worker requests: a notification to 1,000 subscribers costs about 25 requests in total. `MAX_PUSH_SUBSCRIPTIONS` caps how many browsers can subscribe, and with it the cost of each notification; subscriptions that push services report as gone are removed at the first delivery attempt.

### Web Push

**The quickest way** needs no code: share a link to the subscribe page of your deployment.

```
{BASE_URL}/subscribe/?channels=my-shop,news
```

The reader taps **Turn on notifications** and allows them. On iPhone and iPad (iOS 16.4 or later), Apple only allows push in web apps added to the Home Screen; the page explains this to the reader (**Share → Add to Home Screen**, then open it from the icon). If Telegram is set up, the page also links to the bot.

**You, the owner,** can turn on push for any channels, private ones included, in the admin panel under **Push → This device**. On a phone, add the panel to the Home Screen first.

**On your own website,** use the JavaScript SDK:

1. Copy [`push-sw.js`](https://github.com/iprodev/CF-Notification-Manager/blob/main/sdk/javascript/push-sw.js) to your site's root (the deployment also serves it at `{BASE_URL}/sdk/push-sw.js`). It shows the notifications and opens their `url` when clicked.
2. Subscribe from a button click:

```js
import { NotificationClient } from '{BASE_URL}/sdk/NotificationClient.js';

const client = new NotificationClient('{BASE_URL}');
button.onclick = async () => {
  const { missing } = await client.subscribePush(['my-shop', 'news'], { serviceWorker: '/push-sw.js' });
};
// later: await client.unsubscribePush({ serviceWorker: '/push-sw.js' });
```

**The API underneath** works from any origin:

| Request | What it does |
|---------|--------------|
| `GET /push/config` | `webPush.publicKey` for `pushManager.subscribe({ applicationServerKey })`, and the Telegram bot link. |
| `POST /push/subscriptions` | `{ "subscription": <PushSubscription.toJSON()>, "channels": ["a", "b"] }`. Subscribes the browser to 1–50 channels, replacing its earlier list. Returns `201` with `meta.missing`: channels that do not exist yet or that the token cannot read. |
| `POST /push/unsubscribe` | `{ "endpoint": "…" }`. The endpoint URL is secret, so it is the only proof needed. |
| `GET /push/stats` | Subscribers per channel and pending deliveries (master key or panel session). |

The service worker receives this JSON in the `push` event:

```json
{ "id": "…", "channel": "my-shop", "title": "New order", "body": "Order #1042 was placed", "type": "success", "url": "https://…", "createdAt": 1767225600000 }
```

`body` is the plain-text version, cut to about 1,500 characters. `warning` and `error` notifications are sent with high urgency, and push services keep each message no longer than the notification lives.

How it behaves:

- **Private channels:** subscribe with a token that can read them (`Authorization: Bearer <read key>`). Access is checked again at every delivery, so revoking the key or making a channel private stops the messages. Subscriptions made from the admin panel receive every channel they chose.
- **Encryption and keys:** messages are encrypted for each browser (RFC 8291) and signed with VAPID keys that the deployment creates and stores on first use. Nothing needs to be configured. `PUSH_CONTACT` (a `mailto:` or `https:` URL) is sent to push services as the contact; it defaults to the deployment's URL.
- **Clean-up:** a subscription that the push service reports as gone (404 or 410), or that is rejected five times in a row, is removed. Busy services (429 or 5xx) are retried up to five times, honouring `Retry-After`.
- **Push services:** only endpoints of Google (FCM), Mozilla, Apple and Microsoft are accepted. Add others with `PUSH_ALLOWED_HOSTS`.

### Native apps (FCM)

Android, iOS and Flutter apps receive pushes through Firebase Cloud Messaging.

**Set up once:**

1. In the [Firebase console](https://console.firebase.google.com/), create a project (or use your app's), add your Android and iOS apps, and for iOS upload your APNs key under **Project settings → Cloud Messaging**.
2. Under **Project settings → Service accounts**, generate a new private key. This downloads a JSON file.
3. Store the whole JSON as the `FCM_SERVICE_ACCOUNT` secret: a repository secret if you deploy with GitHub Actions, or `npx wrangler secret put FCM_SERVICE_ACCOUNT` and paste it. Deploy again.

**In the app,** get the registration token from Firebase and register it at every start and whenever it changes. With Flutter and the Dart SDK:

```dart
final client = NotificationClient('{BASE_URL}');               // add apiKey: a read key, for private channels
final token = await FirebaseMessaging.instance.getToken();
if (token != null) await client.registerDevice(token, ['my-shop'], platform: DevicePlatform.android);
FirebaseMessaging.instance.onTokenRefresh.listen((t) => client.registerDevice(t, ['my-shop'], platform: DevicePlatform.android));
```

Or with the API: `POST /push/devices` `{ "token": "…", "platform": "android" | "ios" | "web", "channels": ["my-shop"] }`; `POST /push/devices/unregister` `{ "token": "…" }` removes it (for example on sign-out).

Each message has a visible `notification` (title and plain-text body) and `data` with `id`, `channel`, `type`, `url` and `createdAt` as strings, so the app can open the right screen. `warning` and `error` are sent with high priority. Access rules, retries and clean-up are the same as for Web Push: an unregistered token is removed at once.

### Telegram

**Set up once:**

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
2. Add it as the `TELEGRAM_BOT_TOKEN` secret: a repository secret if you deploy with GitHub Actions, or `npx wrangler secret put TELEGRAM_BOT_TOKEN`. Deploy again.
3. In the admin panel, open **Push → Telegram → Connect bot** (or call `POST /telegram/setup`). This registers the webhook and the bot's command menu.

**Send a channel to a group, channel or person:** add the bot to the group or channel (as an administrator for channels), send `/id` there, and link the number in **Push → Telegram**, or:

```bash
curl -X POST {BASE_URL}/telegram/subscriptions -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"channel": "server-alerts", "chatId": "-1001234567890"}'
```

Owner links work for private channels too. `chatId` can also be `@channelusername`. `DELETE /telegram/subscriptions/:channel/:chatId` removes a link and `GET /telegram` lists them all.

**Readers subscribe themselves** to public channels by opening `https://t.me/<bot>?start=<channel>` and pressing **Start**, or with commands:

| Command | Does |
|---------|------|
| `/subscribe <channel>` | Receive a public channel in this chat. |
| `/unsubscribe <channel>` | Stop it. |
| `/list` | Channels this chat receives. |
| `/stop` | Stop everything. |
| `/id` | Show the chat id. |

In groups, only administrators can change subscriptions. Messages show the type icon, the bold title, the plain-text body, the link and the channel name. A chat that blocks or removes the bot loses its self-made subscriptions; owner links stay and show the error in the panel. When a group becomes a supergroup, its links move to the new id automatically.

**Telegram's limits.** Telegram lets a bot send about 30 messages per second in total, one per second to a chat, and 20 per minute to a group or channel; going over brings `429` errors and longer bans. The hub stays below these limits: at most 25 messages per second for the bot, and one per second per chat. Groups and channels get at most 20 per minute; when messages are waiting, they go out one every 3 seconds. Messages that have to wait stay in the queue for their turn, in order. When Telegram still answers `429`, the whole bot pauses for the time Telegram asks, and the message is sent again without counting as a failed attempt. So a channel with 1,000 Telegram chats takes about 40 seconds, and a burst of 50 notifications to one group takes about 2½ minutes to arrive. Browsers and apps are not slowed down by this. If a bot needs more, Telegram's paid broadcasts (enabled in @BotFather, paid in Stars) raise the limit, but this API does not use them.

### Webhooks (Discord, Slack, your server)

Webhooks post every new notification on matching channels somewhere else. Only the owner (master key or panel session) manages them: they can forward private channels. Add them in the panel under **Menu → Webhooks**, or:

```bash
curl -X POST {BASE_URL}/webhooks -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"name": "Team alerts", "kind": "discord", "url": "https://discord.com/api/webhooks/…", "channels": ["shop-*"], "types": ["warning", "error"]}'
```

| `kind` | `url` | What arrives |
|--------|-------|--------------|
| `discord` | A Discord webhook URL (channel settings → Integrations → Webhooks) | An embed with the type icon, title, plain-text body, link, channel and time, in the type's colour. Mentions such as `@everyone` are never triggered. |
| `slack` | A Slack incoming webhook URL (`https://hooks.slack.com/services/…`) | A header with the title, the plain-text body, and the channel and link. |
| `json` | Any public `https` URL | The whole notification as JSON, signed (below). |

`channels` takes names, prefixes ending in `*`, or `*` (the default); `types` limits the types (omit for all). `PATCH /webhooks/:id` changes a webhook (`"enabled": false` pauses it), `DELETE /webhooks/:id` removes it, and `POST /webhooks/:id/test` sends a test message and shows the answer.

Messages are paced to each service's limits: at most 5 per 2 seconds and 30 per minute to a Discord webhook, and one per second to a Slack webhook; the rest wait for their turn, in order. A `429` pauses that webhook for its `Retry-After` and does not count as a failure. Timeouts and server errors are retried up to 5 times. A webhook that no longer exists (`404`/`410`, or `401`/`403` from Discord or Slack) is turned off at once, and any webhook is turned off after 20 rejected messages in a row. `lastError` shows why; turning it on again resets the count.

**Signed JSON.** A `json` webhook gets a `secret` (`whsec_…`) when it is created. Every request carries:

| Header | Value |
|--------|-------|
| `X-Webhook-Id` | The webhook id |
| `X-Webhook-Event` | `notification.created`, or `webhook.test` for test messages |
| `X-Webhook-Timestamp` | Unix seconds |
| `X-Webhook-Signature` | `v1=` + hex HMAC-SHA256 of `<timestamp>.<raw body>`, keyed with the secret |

The body is `{"event": "notification.created", "webhookId": "wh_…", "sentAt": <ms>, "notification": {…}}`. Check the signature over the raw body before parsing it, reject timestamps older than 5 minutes, and answer `2xx` quickly. Every SDK has `verifyWebhook()`. In Node.js without an SDK:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(secret, rawBody, timestamp, signature) {
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = 'v1=' + createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return signature?.length === expected.length && timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}
```

`PATCH /webhooks/:id` with `{"rotateSecret": true}` makes a new secret.

### Delivery reports

`GET /notifications/:channel/:id/delivery` (a key with `publish` access to the channel) answers while the notification exists:

```json
{
  "notificationId": "…", "channel": "my-shop", "status": "done",
  "totals": { "sent": 812, "failed": 3, "removed": 17, "retrying": 0, "opened": 95 },
  "transports": {
    "webPush":  { "sent": 640, "failed": 1, "removed": 15, "retrying": 0, "opened": 71 },
    "fcm":      { "sent": 150, "failed": 0, "removed": 2,  "retrying": 0, "opened": 20 },
    "telegram": { "sent": 20,  "failed": 2, "removed": 0,  "retrying": 0, "opened": 0 },
    "webhooks": { "sent": 2,   "failed": 0, "removed": 0,  "retrying": 0, "opened": 0 },
    "inbox":    { "sent": 0,   "failed": 0, "removed": 0,  "retrying": 0, "opened": 4 }
  }
}
```

`sent` means the push service, Telegram or the webhook accepted the message; `removed` counts devices and subscriptions that no longer existed and were deleted; `failed` counts rejections and messages still failing after the last retry; `retrying` counts messages waiting for another attempt or for their turn under a rate limit. `status` is `sending` while messages are queued or waiting for a retry. In the panel, the chart icon on a notification shows the same report.

**Opens** are reported to `POST /notifications/:channel/:id/opened` with an optional `{"source": "webpush" | "fcm" | "inbox"}` (default `inbox`). Any origin may call it, it is rate limited per IP, and private channels need a read key. The service worker reports clicks on browser notifications by itself (register it with `&opens=0` to turn that off). In apps, call `reportOpened(channel, id, source: fcm)` when the user taps a notification (both values are in the message `data`), and `reportOpened(channel, id)` when someone opens a notification in your own list. Each report is one request, so leave it out where requests are scarce.

## Efficient use

A free Cloudflare account allows 100,000 Worker requests per day, and every API call counts once (the Durable Object behind it has its own, equal daily limit). Static files — the docs, the admin panel, `llms.txt`, `openapi.json` — are free and do not count. When a limit is reached, the API stops answering until 00:00 UTC, so a single badly written client can take the service down for everyone. These rules keep usage low:

1. **Use `/ws` for clients that stay open.** One WebSocket replaces all polling for as long as the page or app is open.
2. **Use `/feed`, not one request per channel.** One `/feed` call for 10 channels costs one request; ten `/notifications/:channel` calls cost ten.
3. **Always send `since`.** A call with no changes is answered from a quick index check and returns an empty list.
4. **Wait `meta.pollAfter` seconds** between calls (60 by default). Call again immediately only while `meta.hasMore` is `true`.
5. **Poll or stay connected only while someone can see the result.** Pause in background tabs (`document.visibilityState`), and sync when an app returns to the foreground.
6. **Back off on errors.** On `429`, wait the number of seconds in `Retry-After`. On `5xx` or network errors, wait 1, 2, 4, 8… minutes, up to 15.
7. **Cache on the client.** Keep notifications and the cursor in local storage, a database or a WordPress option so a restart does not mean a full reload.

Recommended intervals:

| Client | When to sync |
|--------|--------------|
| WordPress plugin / server cron | Every 5–15 minutes, one `/feed` call for all its channels. |
| Website widget | WebSocket (`/ws`) while the tab is visible; the SDKs' `live()` handles this. |
| Mobile app | WebSocket while in the foreground; in the background, a refresh through `/feed` at most every 15 minutes. |
| AI agent / script | When it needs fresh data, and never faster than `pollAfter`. |

**Budget example:** 50 WordPress sites syncing every 10 minutes (7,200 requests), 300 app users opening a live connection a few times a day (about 2,000) and 500 notifications sent (500) add up to under 10,000 requests a day, which is 10% of the free limit. Those 300 users still get every notification instantly.

### Example: sync loop in JavaScript

```js
const BASE = '{BASE_URL}';
const CHANNELS = ['my-shop', 'server-alerts'];
let cursor = localStorage.getItem('nm.cursor');
const store = new Map(JSON.parse(localStorage.getItem('nm.items') || '[]'));

async function sync() {
  const url = new URL('/feed', BASE);
  url.searchParams.set('channels', CHANNELS.join(','));
  if (cursor) url.searchParams.set('since', cursor);

  const res = await fetch(url);
  if (res.status === 429) return later(Number(res.headers.get('Retry-After') || 60));
  if (!res.ok) return later(300);
  const { data, meta } = await res.json();

  if (meta.reset) store.clear();
  for (const c of data.cleared) for (const [id, n] of store) if (n.channel === c.channel) store.delete(id);
  for (const d of data.deleted) store.delete(d.id);
  for (const n of data.items) store.set(n.id, n);
  for (const [id, n] of store) if (n.expiresAt <= Date.now()) store.delete(id);

  cursor = meta.cursor;
  localStorage.setItem('nm.cursor', cursor);
  localStorage.setItem('nm.items', JSON.stringify([...store]));
  render([...store.values()].sort((a, b) => b.createdAt - a.createdAt));

  return meta.hasMore ? sync() : later(meta.pollAfter);
}

function later(seconds) {
  setTimeout(() => (document.visibilityState === 'visible' ? sync() : later(seconds)), seconds * 1000);
}

sync();
```

### Example: Python

```python
import json, time, urllib.request

BASE = "{BASE_URL}"
cursor, store = None, {}

while True:
    url = f"{BASE}/feed?channels=my-shop,server-alerts" + (f"&since={cursor}" if cursor else "")
    with urllib.request.urlopen(url, timeout=15) as r:
        body = json.load(r)
    data, meta = body["data"], body["meta"]
    if meta["reset"]:
        store.clear()
    for c in data["cleared"]:
        store = {k: v for k, v in store.items() if v["channel"] != c["channel"]}
    for d in data["deleted"]:
        store.pop(d["id"], None)
    for n in data["items"]:
        store[n["id"]] = n
    cursor = meta["cursor"]
    time.sleep(0 if meta["hasMore"] else meta["pollAfter"])
```

## Managing notifications and channels

All of these need authentication: the master API key, a panel session, or a scoped key with the scope shown.

| Request | Scope | What it does |
|---------|-------|--------------|
| `PATCH /notifications/:channel/:id` | `publish` | Change `title`, `body` (with optional `format`), `type`, `url` or `data`. Send `null` for `url` or `data` to remove them. The expiry time does not change. Edited notifications show up in `/feed` again with a newer `updatedAt`. |
| `DELETE /notifications/:channel/:id` | `publish` | Delete one notification. |
| `DELETE /notifications/:channel` | `manage` | Delete every notification in a channel; the channel stays. |
| `GET /channels` | `manage` | All channels with counts per type. |
| `POST /channels` | `manage` | Create a channel: `{ "name": "my-shop", "visibility": "private" }` (`visibility` is optional). Returns `201` when created and `200` when it already existed (`meta.created` tells which). |
| `PATCH /channels/:channel` | `manage` | Change visibility: `{ "visibility": "public" }` or `"private"`. |
| `GET /channels/:channel/stats` | `manage` | Active notifications per type for one channel. |
| `DELETE /channels/:channel` | `manage` | Delete a channel and all of its notifications. |
| `GET /keys`, `POST /keys`, `DELETE /keys/:id` | master key or session | List, create and revoke scoped keys. See [Access control](#access-control). |

Each channel keeps at most 1,000 notifications (configurable). When a new one would exceed the limit, the oldest one is removed and reported in `/feed` with `reason: "evicted"`.

## Data model

### Notification

```ts
{
  id: string;          // UUID
  channel: string;
  title: string;
  body: string;        // sanitized HTML
  bodyText: string;    // plain-text version of body
  type: "info" | "success" | "warning" | "error";
  url?: string;        // absolute http(s) link
  data?: object;       // your JSON, unchanged
  createdAt: number;   // Unix milliseconds
  updatedAt: number;   // Unix milliseconds; later than createdAt after an edit
  expiresAt: number;   // Unix milliseconds
}
```

### Channel

```ts
{
  name: string;
  visibility: "public" | "private";
  createdAt: number;
  totalSent: number;           // every notification ever sent, including expired ones
  lastActivityAt: number | null;
  stats: { total: number, byType: { info, success, warning, error } }  // active notifications
}
```

Active counts include notifications that expired in the last few minutes; expired notifications are removed in batches.

## Displaying notifications safely

- The server already sanitizes `body`, but treat it as untrusted anyway: run it through your platform's sanitizer before inserting it into a page (`DOMPurify.sanitize(body)` in browsers, `wp_kses_post( $body )` in WordPress).
- Use `bodyText` wherever HTML cannot be shown: push notifications, emails, logs, terminals, SMS and AI prompts.
- Add `dir="auto"` to the elements that show `title` and `body` so Persian, Kurdish and Arabic text is laid out right to left automatically.
- Open `url` with `rel="noopener noreferrer"`.

## Errors

Every error has the same shape:

```json
{
  "success": false,
  "error": {
    "code": "INVALID_BODY",
    "message": "title: Too small: expected string to have >=1 characters",
    "details": [ { "path": "title", "message": "Too small: expected string to have >=1 characters" } ]
  }
}
```

| Code | HTTP | When |
|------|------|------|
| `INVALID_BODY` | 400 | The JSON body is missing, malformed or fails validation. `details` lists every problem. |
| `INVALID_CHANNEL` | 400 | A channel name breaks the naming rules. |
| `INVALID_QUERY` | 400 | A query parameter is invalid. |
| `INVALID_CURSOR` | 400 | The list cursor is invalid or was created with a different `order`/`type`. |
| `UNAUTHORIZED` | 401 | Missing, wrong, expired or revoked token, or wrong login. Read endpoints also return it for an invalid token. |
| `FORBIDDEN` | 403 | The token is valid but its key lacks the scope or channel access this request needs. |
| `NOT_FOUND` | 404 | The channel, notification, webhook or route does not exist. |
| `METHOD_NOT_ALLOWED` | 405 | The path exists but not with this method; see the `Allow` header. |
| `IDEMPOTENCY_CONFLICT` | 409 | An `Idempotency-Key` was reused with a different body. |
| `PAYLOAD_TOO_LARGE` | 413 | The request body is larger than 64 KB. |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | Write requests must use `Content-Type: application/json`. |
| `UPGRADE_REQUIRED` | 426 | `/ws` was called without a WebSocket upgrade. |
| `RATE_LIMITED` | 429 | Too many requests or failed logins; wait `Retry-After` seconds. |
| `UNAVAILABLE` | 503 | Too many open WebSockets (poll `/feed` or retry later), or `MAX_PUSH_SUBSCRIPTIONS` reached. |
| `NOT_CONFIGURED` | 503 | Panel login is disabled because no password is set, or Telegram or FCM is used without its secret (`TELEGRAM_BOT_TOKEN`, `FCM_SERVICE_ACCOUNT`). |
| `INTERNAL_ERROR` | 500 | Unexpected failure. Retry with backoff. |

## Limits

| Limit | Value |
|-------|-------|
| Channel name | 1–64 characters: `a-z`, `0-9`, `-` (not first or last) |
| Title | 255 characters |
| Body | 10,000 characters |
| `data` | 8 KB as JSON |
| `url` | 2,048 characters |
| Request body | 64 KB |
| TTL | 60 seconds to 30 days (default 7 days) |
| Notifications per channel | 1,000 (oldest removed first) |
| Channels per `/feed` or `/broadcast` call | 50 |
| Public reads and WebSocket connects | 120 per minute per IP address (best effort) |
| Open WebSocket connections | 10,000 per deployment |
| Failed logins | 5 per 15 minutes per IP, then a 15-minute lock |
| Session lifetime | 12 hours |
| Scoped keys | 1,000 active; 1–50 channel patterns each; expiry up to 3,650 days |
| Revoked key reaching writes | up to 60 seconds (reads: immediately) |
| Web Push subscriptions | 10,000 (`MAX_PUSH_SUBSCRIPTIONS`); 1–50 channels each |
| Telegram subscriptions | 10,000; 50 channels per chat |
| Push delivery | batches of up to 40 messages, about one batch per second |
| Telegram delivery | 25 messages per second per bot; 1 per second per chat; 20 per minute per group or channel |
| Webhook delivery | Discord: 5 per 2 seconds and 30 per minute per webhook; Slack: 1 per second |
| Templates | 200; `vars` up to 50 values of 2,000 characters |
| Scheduled notifications | 1,000 pending; first send within 366 days; repeats at most hourly |
| Webhooks | 50; turned off after 20 rejected messages in a row; 10-second timeout |
| Delivery reports | kept as long as the notification; one storage write per notification and transport per delivery batch, and one per reported open |

Cloudflare's own free-plan limits apply on top: 100,000 Worker requests, 100,000 Durable Object requests, 5 million SQLite rows read and 100,000 rows written per day. See [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).

## Guide for AI agents

If you are an automated agent using this API:

1. Read [`/openapi.json`](/openapi.json) for exact schemas. The base URL is the origin you fetched this document from.
2. **Publishing:** `POST /notify` with `Authorization: Bearer <key>` (a key with the `publish` scope, or the master key) and `Content-Type: application/json`. Prefer `"format": "text"` unless you need formatting. Always send an `Idempotency-Key` header (for example a hash of the event) so retries never create duplicates.
3. **Reading:** public channels need no key; for private channels send a key with the `read` scope. If you can hold a WebSocket open, connect to `/ws?channels=…` and apply its messages. Otherwise use `GET /feed?channels=…` and store `meta.cursor`; pass it as `since` next time. Do not call more often than `meta.pollAfter` seconds unless `meta.hasMore` is `true`.
4. **Errors:** on `400`, read `error.details` and fix the request rather than retrying it unchanged. `401` means the token is wrong, expired or revoked and `403` means it lacks a scope or channel: neither goes away by retrying. On `429`, wait `Retry-After` seconds. On `5xx`, retry with exponential backoff.
5. Use `bodyText` when you pass notification content to a language model or show it as plain text.
6. Never put secrets or passwords in notifications. Public channels are readable by anyone who knows their name; use private channels for anything else. `GET /auth/session` tells you what your key may do.
7. To alert people rather than programs, publish normally: subscribers get it through Web Push, FCM, Telegram and webhooks without extra calls. Use `/scheduled` instead of a timer of your own, and templates for messages you send often.
8. To check that a notification reached people, read `GET /notifications/:channel/:id/delivery` once it says `"status": "done"`; do not poll it in a loop.

## Client SDKs

Official clients live in [`sdk/`](https://github.com/iprodev/CF-Notification-Manager/tree/main/sdk). Each one covers the whole API and includes **FeedSync**, which implements the sync loop described in [Efficient use](#efficient-use). FeedSync makes one `/feed` request for all channels, keeps a local copy, waits `pollAfter`, honours `Retry-After`, backs off on errors and stores its state as plain JSON.

| Language | Install | Notes |
|----------|---------|-------|
| JavaScript / TypeScript | copy `NotificationClient.js`, or import from `https://cdn.jsdelivr.net/gh/iprodev/CF-Notification-Manager@main/sdk/javascript/NotificationClient.js` | Browsers, Node.js 18+, Deno, Bun, Workers. `live()` for real time, `watch()` for polling. Both pause in hidden tabs. |
| Dart / Flutter | `git:` dependency with `path: sdk/dart` | `live()` / `watch()` streams. Pause the subscription when the app goes to the background. |
| Kotlin | copy the sources, or `gradle publishToMavenLocal` | Android and JVM. Collect `live()` inside `repeatOnLifecycle`. |
| Python | `pip install "git+https://github.com/iprodev/CF-Notification-Manager#subdirectory=sdk/python"` | Standard library only; Python 3.9+. |
| Go | `go get github.com/iprodev/cf-notification-manager/sdk/go@main` | Standard library only; `Watch(ctx, …)`. |
| Rust | `cf-notifications = { git = "https://github.com/iprodev/CF-Notification-Manager" }` | async, reqwest with rustls. |
| PHP | copy `NotificationClient.php` | PHP 8.1+. Run `sync()` from cron and store the state yourself. |
| WordPress | copy into your plugin | Admin notices. One request for all channels, at most every 10 minutes, with backoff during outages. |

Example in JavaScript:

```js
import { NotificationClient } from './NotificationClient.js';

const client = new NotificationClient('{BASE_URL}');
const sync = client.sync(['my-shop', 'server-alerts'], { state: JSON.parse(localStorage.getItem('nm') || 'null') });
sync.live((result) => {   // WebSocket; falls back to polling where unavailable
  localStorage.setItem('nm', JSON.stringify(sync));
  render(result.notifications);
});
```

Example in Flutter:

```dart
final sync = NotificationClient('{BASE_URL}').sync(['my-shop']);
final sub = sync.live().listen((r) => setState(() => items = r.notifications));
// AppLifecycleState.paused → sub.pause();  resumed → sub.resume();
```

Every SDK takes an optional key (`apiKey`) and sends it with each request, so the same code reads private channels when given a read-only key:

```js
const client = new NotificationClient('{BASE_URL}', { apiKey: 'nmk_…' }); // a key with only the "read" scope
```

FeedSync drops a channel's notifications when the channel is cleared, made private (`access_revoked`) or listed in `missing`, and `live()` stops with an `UNAUTHORIZED` error when the key is revoked.

Publishing uses the same client with a `publish` key or the master key, on a server only: `notify`, `broadcast` (both accept a template and variables), `schedule`, `listScheduled`, `cancelScheduled`, `updateNotification`, `deleteNotification`, `clearChannel` and the channel methods (including `setChannelVisibility`). With the master key the SDKs also manage templates (`putTemplate`, `listTemplates`, `deleteTemplate`) and keys (`createKey`, `listKeys`, `revokeKey`). The JavaScript, Dart and Kotlin SDKs register native apps for FCM with `registerDevice`. Every SDK except WordPress reads delivery reports (`getDelivery`), reports opens (`reportOpened`), manages webhooks (`createWebhook`, `listWebhooks`, `updateWebhook`, `testWebhook`, `deleteWebhook`) and checks signed webhook requests (`verifyWebhook`). Each SDK's README has the details.

## Deploying your own copy

The service runs on a free Cloudflare account. No domain is needed — it is served from `https://<name>.<your-account>.workers.dev`.

**From GitHub (no computer needed):**

1. Fork the repository.
2. In the Cloudflare dashboard, open **Workers & Pages** once so your `workers.dev` subdomain exists.
3. Create an API token from the **Edit Cloudflare Workers** template and note your account ID.
4. In your fork, open **Settings → Secrets and variables → Actions** and add `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `UI_PASSWORD` (at least 8 characters) and `API_KEY` (a long random string).
5. Open **Actions → Deploy → Run workflow**. Later pushes to `main` are tested and deployed automatically.

**From a computer:**

```bash
npm ci
npx wrangler login
npx wrangler secret put UI_PASSWORD
npx wrangler secret put API_KEY
npm run deploy
```

Settings live in `wrangler.jsonc` under `vars`:

| Variable | Default | Meaning |
|----------|---------|---------|
| `UI_USERNAME` | `admin` | Panel username. |
| `MAX_NOTIFICATIONS_PER_CHANNEL` | `1000` | Oldest notifications are removed above this. |
| `DEFAULT_TTL_SECONDS` | `604800` | Used when a request has no `ttl` (7 days). |
| `MAX_TTL_SECONDS` | `2592000` | Upper bound for `ttl` (30 days). |
| `SESSION_TTL_SECONDS` | `43200` | Panel session lifetime (12 hours). |
| `MIN_POLL_INTERVAL_SECONDS` | `60` | Value of `meta.pollAfter`. Raise it to save requests. |
| `PUBLIC_RATE_LIMIT_PER_MINUTE` | `120` | Public reads per IP per minute. |
| `ADMIN_CORS_ORIGINS` | empty | Comma-separated origins allowed to call write endpoints from a browser. Empty means same-origin only. Public reads always allow every origin. |
| `PUSH_CONTACT` | empty | Contact sent to push services: a `mailto:` or `https:` URL. Empty uses the deployment's URL. |
| `MAX_PUSH_SUBSCRIPTIONS` | `10000` | Maximum browsers subscribed to Web Push. |
| `PUSH_ALLOWED_HOSTS` | empty | Extra push service hosts, comma-separated (a leading `.` allows subdomains). |
| `DEFAULT_CHANNEL_VISIBILITY` | `public` | Visibility of new channels, including those created by sending to a new name. Set `private` to make every new channel private. |

Secrets: `UI_PASSWORD` enables the panel login and `API_KEY` is the master key for programmatic access (scoped keys are created from it or from the panel). The optional `TELEGRAM_BOT_TOKEN` enables Telegram and `FCM_SERVICE_ACCOUNT` (the service account JSON from Firebase) enables native app push; with GitHub Actions add them as repository secrets and the Deploy workflow sets them. Both need at least 8 characters; set them with `wrangler secret put` or through the GitHub workflow, never in `wrangler.jsonc`.

## Changes in version 2.4.1

- Telegram messages stay within Telegram's limits (25 per second per bot, 1 per second per chat, 20 per minute per group or channel), and webhook messages within Discord's and Slack's. Messages wait for their turn instead of being rejected, and a `429` pauses sending without using up an attempt.

## Changes in version 2.4

- **Webhooks** to Discord, Slack and your own server (signed JSON): `GET`/`POST /webhooks`, `GET`/`PATCH`/`DELETE /webhooks/:id`, `POST /webhooks/:id/test`.
- **Delivery reports:** `GET /notifications/:channel/:id/delivery`, and opens reported to `POST /notifications/:channel/:id/opened` (the service worker reports clicks).
- `GET /push/stats` includes webhook counts.
- SDKs: `getDelivery`, `reportOpened`, webhook methods and `verifyWebhook`.
- Admin panel: **Menu → Webhooks**, and a delivery report on every notification.

## Changes in version 2.3

- **Native app push (FCM):** `POST /push/devices`, `POST /push/devices/unregister`, the `FCM_SERVICE_ACCOUNT` secret, and `registerDevice` in the JavaScript, Dart and Kotlin SDKs.
- **Templates:** `PUT`/`GET`/`DELETE /templates/:name`, and `template` + `vars` on `/notify`, `/broadcast` and `/scheduled`.
- **Scheduled and recurring notifications:** `POST`/`GET /scheduled`, `GET`/`DELETE /scheduled/:id`, with time-zone-aware repeats.
- `title` and `body` are optional on `/notify` and `/broadcast` when a template is given.
- Admin panel: a **Menu** with Scheduled and Templates pages, templates and **Later** in the Send dialog, and a fix for the editor losing typed text after it was opened a second time.

## Changes in version 2.2

- **Web Push** to browsers and phones: `GET /push/config`, `POST /push/subscriptions`, `POST /push/unsubscribe`, `GET /push/stats`, a public subscribe page at `/subscribe/`, the service worker `push-sw.js`, and `subscribePush()` in the JavaScript SDK. VAPID keys are created automatically.
- **Telegram:** owner links (`/telegram/subscriptions`), bot commands for readers, `POST /telegram/setup`.
- The admin panel has a **Push** page and can be added to the Home Screen.
- New settings `PUSH_CONTACT`, `MAX_PUSH_SUBSCRIPTIONS`, `PUSH_ALLOWED_HOSTS` and the optional secret `TELEGRAM_BOT_TOKEN`.

## Changes in version 2.1

- **Private channels** (`visibility`), set on `POST /channels`, changed with `PATCH /channels/:channel`, with `DEFAULT_CHANNEL_VISIBILITY` for new channels.
- **Scoped API keys** (`read`, `publish`, `manage`, limited to channel patterns, optional expiry, revocable): `GET`/`POST /keys`, `DELETE /keys/:id`, and a **Keys** page in the panel.
- Read endpoints accept a token (header or `?token=`); an invalid token now gets `401` there instead of being ignored. New error `403 FORBIDDEN`.
- `GET /auth/session` works with any valid token and returns its scopes and channels.
- `cleared` entries can have the reason `access_revoked`; `meta.missing` also lists private channels you cannot read.
- Existing deployments keep working unchanged: every existing channel stays public.

## Changes in version 2

Version 2 replaces Workers KV with a SQLite-backed Durable Object. That fixes lost counter updates, duplicate pages and KV's daily list/write limits. Breaking changes:

- Panel tokens are now random, expiring session tokens. The old `base64(username:password)` token is no longer accepted.
- `POST /broadcast` needs `channels` or `"all": true`; an empty or missing list is an error instead of "send to everyone".
- `ttl` must be at least 60 seconds (Cloudflare's minimum); a smaller value is `400` instead of a server error.
- Validation errors are `400` with `details` instead of `500`, and unknown fields are rejected.
- `POST /channels` returns `200` (not `201`) when the channel already existed.
- The admin panel moved to `/admin/`; `UI_PATH` was removed.
- List cursors have a new format; cursors from version 1 are rejected with `INVALID_CURSOR`.
- Notifications gained `bodyText`, `updatedAt` and the optional `url`; the body limit grew from 2,000 to 10,000 characters.
- Data stored in KV by version 1 is not migrated.
