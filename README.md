# Notification Manager API

A personal-use notification management REST API built on Cloudflare Workers + KV.

- **Owner** pushes notifications via `POST /notify` or `POST /broadcast`
- **Client apps** poll their channel via `GET /notifications/:channel` (no auth required)
- **Management UI** available at the path set by `UI_PATH` (default: `GET /`)

## Setup

```bash
npm install

# Create a KV namespace
wrangler kv:namespace create NOTIFICATIONS_KV
wrangler kv:namespace create NOTIFICATIONS_KV --preview

# Copy the IDs into wrangler.toml, then:
npm run dev      # local dev
npm run deploy   # production
```

---

## Authentication

All write operations (POST, PATCH, DELETE) require a `Bearer` token.

### UI Login (browser)

The management UI at `UI_PATH` is protected by a login screen. Set credentials in `wrangler.toml`:

```toml
UI_USERNAME = "admin"
UI_PASSWORD = "your-password"
```

The token is `btoa("username:password")` — generated automatically after login and stored in `sessionStorage`.

### API Key (programmatic access)

Set a static API key in `wrangler.toml` for use in scripts or external integrations:

```toml
API_KEY = "your-secret-api-key"
```

Then pass it as a Bearer token:

```bash
curl -X POST http://localhost:8787/notify \
  -H 'Authorization: Bearer your-secret-api-key' \
  -H 'Content-Type: application/json' \
  -d '{"channel": "my-app", "title": "Hello", "body": "World", "type": "info"}'
```

Leave `API_KEY` empty (`""`) to disable API key auth.

> **Production tip:** Use `wrangler secret put API_KEY` and `wrangler secret put UI_PASSWORD` instead of storing secrets in `wrangler.toml`.

---

## Endpoints

### `GET /`  _(or `UI_PATH`)_

Opens the management dashboard. Returns HTML — not JSON.

```bash
open http://localhost:8787/
```

---

### `POST /auth/login`

Exchange credentials for a Bearer token (used by the UI).

```bash
curl -X POST http://localhost:8787/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username": "admin", "password": "changeme"}'
```

**Response `200`:**
```json
{ "success": true, "data": { "token": "YWRtaW46Y2hhbmdlbWU=" } }
```

---

### `POST /channels`

Create a channel explicitly (idempotent — safe to call if it already exists). Requires auth.

```bash
curl -X POST http://localhost:8787/channels \
  -H 'Authorization: Bearer YOUR_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{"name": "my-app"}'
```

**Response `201`:**
```json
{ "success": true, "data": { "name": "my-app", "createdAt": 1700000000000, "totalSent": 0 } }
```

---

### `POST /notify`

Send a notification to a specific channel. Requires auth. Auto-creates the channel if it doesn't exist.

```bash
curl -X POST http://localhost:8787/notify \
  -H 'Authorization: Bearer YOUR_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{
    "channel": "my-app",
    "title": "New Order",
    "body": "Order #1042 has been placed",
    "type": "info",
    "data": { "orderId": 1042 },
    "ttl": 86400
  }'
```

**Response `201`:**
```json
{
  "success": true,
  "data": {
    "id": "uuid-v4",
    "channel": "my-app",
    "title": "New Order",
    "body": "Order #1042 has been placed",
    "type": "info",
    "data": { "orderId": 1042 },
    "createdAt": 1700000000000,
    "expiresAt": 1700086400000
  }
}
```

| Field     | Required | Notes |
|-----------|----------|-------|
| `channel` | Yes | Lowercase alphanumeric + hyphens, max 64 chars |
| `title`   | Yes | Max 255 chars |
| `body`    | Yes | Max 2000 chars |
| `type`    | No | `info` \| `success` \| `warning` \| `error` (default: `info`) |
| `data`    | No | Arbitrary JSON object |
| `ttl`     | No | Seconds; default `DEFAULT_TTL_SECONDS` (604800), max `MAX_TTL_SECONDS` (2592000) |

---

### `POST /broadcast`

Send an identical notification to multiple channels at once. Requires auth. Omit `channels` to target all registered channels.

```bash
# Broadcast to specific channels
curl -X POST http://localhost:8787/broadcast \
  -H 'Authorization: Bearer YOUR_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{
    "channels": ["app1", "app2"],
    "title": "Scheduled Maintenance",
    "body": "Downtime at 2AM UTC for 30 minutes",
    "type": "warning",
    "ttl": 3600
  }'

# Broadcast to ALL channels (omit "channels")
curl -X POST http://localhost:8787/broadcast \
  -H 'Authorization: Bearer YOUR_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{
    "title": "System Update",
    "body": "A new version has been deployed",
    "type": "success"
  }'
```

**Response `200`:**
```json
{
  "success": true,
  "data": {
    "sent": 2,
    "channels": ["app1", "app2"]
  }
}
```

---

### `GET /notifications/:channel`

List notifications for a channel. **No auth required** — intended for client app polling.

```bash
# Default (newest 20)
curl http://localhost:8787/notifications/my-app

# With filters
curl "http://localhost:8787/notifications/my-app?type=error&limit=10&order=asc"

# Next page using cursor from previous response
curl "http://localhost:8787/notifications/my-app?cursor=CURSOR_STRING&limit=20"
```

**Query params:**

| Param   | Default | Notes |
|---------|---------|-------|
| `type`  | —       | Filter: `info` \| `success` \| `warning` \| `error` |
| `limit` | `20`    | 1–100 |
| `order` | `desc`  | `asc` \| `desc` |
| `cursor`| —       | Opaque string from previous `meta.cursor` |

**Response `200`:**
```json
{
  "success": true,
  "data": [ ...Notification[] ],
  "meta": {
    "count": 20,
    "cursor": "opaque-cursor-string",
    "hasMore": true
  }
}
```

---

### `GET /notifications/:channel/:id`

Fetch a single notification by ID. No auth required.

```bash
curl http://localhost:8787/notifications/my-app/550e8400-e29b-41d4-a716-446655440000
```

---

### `PATCH /notifications/:channel/:id`

Update a notification's fields. Requires auth. All fields optional.

```bash
curl -X PATCH http://localhost:8787/notifications/my-app/550e8400-e29b-41d4-a716-446655440000 \
  -H 'Authorization: Bearer YOUR_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{"title": "Updated title", "type": "success"}'
```

**Response `200`:**
```json
{ "success": true, "data": { ...Notification } }
```

---

### `DELETE /notifications/:channel/:id`

Delete a single notification. Requires auth.

```bash
curl -X DELETE http://localhost:8787/notifications/my-app/550e8400-e29b-41d4-a716-446655440000 \
  -H 'Authorization: Bearer YOUR_TOKEN'
```

**Response `200`:**
```json
{ "success": true, "data": { "deleted": true } }
```

---

### `DELETE /notifications/:channel`

Delete **all** notifications in a channel (channel metadata is preserved). Requires auth.

```bash
curl -X DELETE http://localhost:8787/notifications/my-app \
  -H 'Authorization: Bearer YOUR_TOKEN'
```

**Response `200`:**
```json
{ "success": true, "data": { "deleted": 52 } }
```

---

### `GET /channels`

List all registered channels with live stats. Requires auth.

```bash
curl http://localhost:8787/channels \
  -H 'Authorization: Bearer YOUR_TOKEN'
```

**Response `200`:**
```json
{
  "success": true,
  "data": [
    {
      "name": "my-app",
      "createdAt": 1700000000000,
      "totalSent": 142,
      "stats": {
        "total": 30,
        "byType": { "info": 20, "success": 5, "warning": 3, "error": 2 }
      }
    }
  ]
}
```

---

### `GET /channels/:channel/stats`

Get live stats for a specific channel. Requires auth.

```bash
curl http://localhost:8787/channels/my-app/stats \
  -H 'Authorization: Bearer YOUR_TOKEN'
```

**Response `200`:**
```json
{
  "success": true,
  "data": {
    "channel": "my-app",
    "total": 30,
    "byType": { "info": 20, "success": 5, "warning": 3, "error": 2 }
  }
}
```

---

### `DELETE /channels/:channel`

Delete a channel and **all** its notifications permanently. Requires auth.

```bash
curl -X DELETE http://localhost:8787/channels/my-app \
  -H 'Authorization: Bearer YOUR_TOKEN'
```

**Response `200`:**
```json
{
  "success": true,
  "data": { "deleted": true, "notificationsRemoved": 30 }
}
```

---

## Error Responses

All errors follow this shape:
```json
{ "success": false, "error": { "code": "ERROR_CODE", "message": "Human readable message" } }
```

| Code | HTTP | Trigger |
|------|------|---------|
| `INVALID_BODY` | 400 | Missing/invalid request fields |
| `INVALID_CHANNEL` | 400 | Channel name fails regex validation |
| `NOT_FOUND` | 404 | Channel or notification not found |
| `METHOD_NOT_ALLOWED` | 405 | Wrong HTTP method |
| `UNAUTHORIZED` | 401 | Missing or invalid auth token |
| `INTERNAL_ERROR` | 500 | Unexpected failure |

---

## Environment Variables

Set in `wrangler.toml` under `[vars]`. Use `wrangler secret put` for sensitive values in production.

| Variable | Default | Description |
|----------|---------|-------------|
| `MAX_NOTIFICATIONS_PER_CHANNEL` | `1000` | Oldest notifications are deleted when exceeded |
| `DEFAULT_TTL_SECONDS` | `604800` | Default TTL for notifications (7 days) |
| `MAX_TTL_SECONDS` | `2592000` | Maximum allowed TTL (30 days) |
| `UI_USERNAME` | `admin` | Username for the management UI login |
| `UI_PASSWORD` | `changeme` | Password for the management UI login |
| `UI_PATH` | `/` | URL path where the management UI is served |
| `API_KEY` | `""` | Static Bearer token for programmatic API access; leave empty to disable |

---

## Data Model

### Notification
```typescript
{
  id: string;          // UUID v4
  channel: string;
  title: string;       // max 255 chars
  body: string;        // max 2000 chars
  type: "info" | "success" | "warning" | "error";
  data?: Record<string, unknown>;
  createdAt: number;   // Unix ms
  expiresAt: number;   // Unix ms
}
```

### KV Key Design
```
notif:{channel}:{timestamp_15digit_padded}:{uuid}   → Notification JSON
channel:{name}                                      → Channel JSON
```

Timestamps are zero-padded to 15 digits, ensuring lexicographic order equals chronological order.
