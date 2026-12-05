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

## Private channels and keys

Public channels need no key. For private channels, give the client a key with only the `read` scope; it is sent with every request and, for `live()`, as `?token=` because browsers cannot set WebSocket headers:

```js
const client = new NotificationClient(url, { apiKey: 'nmk_…' }); // read-only key
const sync = client.sync(['team-alerts']);
sync.live(render, { onError: (e) => e.code === 'UNAUTHORIZED' && askForNewKey() });
```

With the master key (server side):

```js
const { key, token } = await admin.createKey({ name: 'Android app', scopes: ['read'], channels: ['team-*'], expiresInDays: 365 });
await admin.createChannel('team-alerts', { visibility: 'private' });
await admin.setChannelVisibility('team-alerts', 'public');
await admin.listKeys();
await admin.revokeKey(key.id);
await client.session(); // { via: 'key', scopes: ['read'], channels: ['team-*'], … }
```

A request outside the key's scopes or channels throws `FORBIDDEN` (403).

## Push notifications (browsers)

Notifications can reach readers even when your page is closed. Copy [`push-sw.js`](push-sw.js) to the root of your site, then subscribe from a button click (browsers only allow it after a user gesture):

```js
const client = new NotificationClient(url);            // add { apiKey } with a read key for private channels
button.onclick = async () => {
  const { channels, missing } = await client.subscribePush(['my-shop', 'news'], { serviceWorker: '/push-sw.js' });
};
await client.pushStatus({ serviceWorker: '/push-sw.js' });   // { supported, permission, subscribed, channels }
await client.unsubscribePush({ serviceWorker: '/push-sw.js' });
NotificationClient.pushSupported();                          // false on iOS outside Home Screen web apps
```

`subscribePush` asks for permission, registers the service worker, subscribes with the deployment's VAPID key and sends the subscription to the API. Calling it again replaces the channel list. Without your own site, share `https://your-worker.workers.dev/subscribe/?channels=my-shop` instead. The deployment also serves this SDK at `/sdk/NotificationClient.js`.

## Errors

All methods throw `NotificationAPIError`, which has `code`, `status`, `details` and `retryAfter`.

## Templates, scheduling and native apps

```js
await admin.putTemplate('order-shipped', { title: 'Order {{orderId}} shipped', body: 'Hi {{name|there}}', format: 'text' });
await admin.notify({ channel: 'my-shop', template: 'order-shipped', vars: { orderId: 1042 } });

const s = await admin.schedule({
  channel: 'team', title: 'Stand-up', body: 'In 10 minutes', format: 'text',
  sendAt: '2026-12-07T09:20:00+01:00',
  repeat: { every: 'day', timezone: 'Europe/Stockholm', count: 30 },
});
await admin.listScheduled();
await admin.cancelScheduled(s.id);

// React Native / Capacitor / Flutter web apps with Firebase: register the FCM token.
await client.registerDevice(fcmToken, ['my-shop'], { platform: 'android' });
```

## Delivery reports and webhooks

```js
const report = await admin.getDelivery('my-shop', id);
// report.totals → { sent, failed, removed, retrying, opened }; report.transports.webPush / fcm / telegram / webhooks / inbox

// Count opens from your own UI (push-sw.js reports Web Push clicks itself; ?opens=0 turns that off).
await client.reportOpened('my-shop', id);                       // source: 'inbox'
await client.reportOpened('my-shop', id, { source: 'fcm' });    // a tapped app notification

// Post new notifications to Discord, Slack or your server (master key).
await admin.createWebhook({ name: 'Alerts', kind: 'discord', url: discordUrl, channels: ['shop-*'], types: ['error'] });
const hook = await admin.createWebhook({ name: 'Backend', kind: 'json', url: 'https://api.example.com/hooks/notifications' });
// keep hook.secret on your server
```

Check json webhook requests on your server with the raw body:

```js
import { verifyWebhook } from './NotificationClient.js';

app.post('/hooks/notifications', express.text({ type: 'application/json' }), async (req, res) => {
  const ok = await verifyWebhook(process.env.WEBHOOK_SECRET, req.body,
    req.get('X-Webhook-Timestamp'), req.get('X-Webhook-Signature'));
  if (!ok) return res.sendStatus(401);
  const { event, notification } = JSON.parse(req.body);
  res.sendStatus(204);
});
```
