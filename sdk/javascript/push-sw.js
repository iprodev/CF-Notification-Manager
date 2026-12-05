/*
 * Notification Manager — Web Push service worker.
 *
 * Shows push notifications sent by the Notification Manager API and opens their
 * link when clicked. Serve this file from your own site (for example as /push-sw.js)
 * and register it with the API's address:
 *
 *   navigator.serviceWorker.register('/push-sw.js?api=' + encodeURIComponent('https://your-worker.workers.dev'));
 *
 * The SDK's subscribePush() does this for you. The deployment itself serves the same
 * file as /sw.js for its own subscribe page and admin panel.
 */
/* eslint-env serviceworker */
'use strict';

const API_BASE = new URL(self.location.href).searchParams.get('api') || self.location.origin;
const STATE_CACHE = 'nm-push';
const STATE_URL = '/__nm-push-state';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'Notification', body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'Notification';
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || '',
      tag: data.id || undefined,
      dir: 'auto',
      icon: new URL('/icons/icon-192.png', API_BASE).href,
      badge: new URL('/icons/badge-96.png', API_BASE).href,
      timestamp: data.createdAt || Date.now(),
      requireInteraction: data.type === 'error',
      data: { url: data.url || null, channel: data.channel, id: data.id },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = event.notification.data && event.notification.data.url;
  const url = target || self.registration.scope;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      for (const w of windows) {
        if (w.url === url && 'focus' in w) return w.focus();
      }
      return self.clients.openWindow(url);
    }),
  );
});

// Browsers sometimes replace a subscription; subscribe again to the same channels.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(STATE_CACHE);
      const saved = await cache.match(STATE_URL);
      if (!saved) return;
      const state = await saved.json();
      const options = event.oldSubscription ? event.oldSubscription.options : null;
      const subscription =
        event.newSubscription ||
        (await self.registration.pushManager.subscribe(
          options || { userVisibleOnly: true, applicationServerKey: state.publicKey },
        ));
      const headers = { 'Content-Type': 'application/json' };
      if (state.token) headers.Authorization = 'Bearer ' + state.token;
      await fetch(new URL('/push/subscriptions', API_BASE), {
        method: 'POST',
        headers,
        body: JSON.stringify({ subscription: subscription.toJSON(), channels: state.channels }),
      });
      if (event.oldSubscription) {
        await fetch(new URL('/push/unsubscribe', API_BASE), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: event.oldSubscription.endpoint }),
        }).catch(() => {});
      }
    })(),
  );
});
