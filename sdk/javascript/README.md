# JavaScript / TypeScript SDK

One ES module with no dependencies, typed via `NotificationClient.d.ts`. It runs in browsers, Node.js 18+, Deno, Bun and Cloudflare Workers.

## Install

Copy `NotificationClient.js` (and `NotificationClient.d.ts` for types) into your project, or import it straight from GitHub through jsDelivr:

```js
import { NotificationClient } from 'https://cdn.jsdelivr.net/gh/iprodev/CF-Notification-Manager@main/sdk/javascript/NotificationClient.js';
```

## Show notifications on a page

```js
const client = new NotificationClient('https://your-worker.workers.dev');
const saved = JSON.parse(localStorage.getItem('nm') || 'null');
const sync = client.sync(['my-shop', 'server-alerts'], { state: saved });

const stop = sync.live((result) => {
  localStorage.setItem('nm', JSON.stringify(sync));
  render(result.notifications); // newest first; result.added / updated / removed say what changed
}, { onError: console.warn, onStatus: (s) => setBadge(s) /* connecting | live | offline */ });
```

`live()` keeps a WebSocket open, so changes arrive instantly. It reconnects with backoff, resumes from the last cursor and closes while the tab is hidden. Where WebSocket is not available it falls back to `watch()`, which polls `/feed` every `pollAfter` seconds. In Node.js 18–21, pass a WebSocket implementation: `{ WebSocket: (await import('ws')).default }`. Call `stop()` to end either one. Insert `body` only after sanitizing it (for example with `DOMPurify.sanitize(n.body)`), or show `n.bodyText`.

## Publish (server side)

```js
const admin = new NotificationClient(url, { apiKey: process.env.API_KEY });

await admin.notify(
  { channel: 'my-shop', title: 'New order', body: 'Order #1042', format: 'text', type: 'success', data: { orderId: 1042 } },
  { idempotencyKey: 'order-1042' },
);
await admin.broadcast({ channels: ['shop-a', 'shop-b'], title: 'Maintenance', body: 'Tonight 02:00 UTC' });
await admin.updateNotification('my-shop', id, { title: 'Order shipped', url: null });
```

Other methods: `feed`, `getNotifications`, `getNotification`, `iterateNotifications`, `getNotificationsFromChannels`, `deleteNotification`, `clearChannel`, `listChannels`, `createChannel`, `deleteChannel`, `getChannelStats` and `health`.

## Errors

All methods throw `NotificationAPIError`, which has `code`, `status`, `details` and `retryAfter`.
