// End-to-end tests against a running Worker: NM_BASE_URL and NM_API_KEY (see sdk/e2e/run.sh).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FeedSync, NotificationAPIError, NotificationClient } from '../NotificationClient.js';

const BASE = process.env.NM_BASE_URL;
const KEY = process.env.NM_API_KEY;
const uniq = (p) => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

test('timeouts become NotificationAPIError TIMEOUT', async () => {
  const hanging = (_url, { signal }) =>
    new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))),
    );
  const client = new NotificationClient('https://example.invalid', { timeoutMs: 20, fetch: hanging });
  await assert.rejects(client.health(), (e) => e instanceof NotificationAPIError && e.code === 'TIMEOUT');
});

test('write methods need an apiKey', async () => {
  const client = new NotificationClient('https://example.invalid');
  await assert.rejects(client.notify({ channel: 'x', title: 't', body: 'b' }), (e) => e.code === 'UNAUTHORIZED');
});

test('publish, sync, edit, delete and resume', { skip: !BASE }, async () => {
  const admin = new NotificationClient(BASE, { apiKey: KEY });
  const reader = new NotificationClient(BASE);
  const a = uniq('js');
  const b = uniq('js');

  const sync = reader.sync([a, b]);
  let r = await sync.sync();
  assert.equal(r.notifications.length, 0);
  assert.deepEqual([...r.missing].sort(), [a, b].sort());

  const input = { channel: a, title: 'One', body: 'first line\nsecond', format: 'text', data: { n: 1 } };
  const n1 = await admin.notify(input, { idempotencyKey: `k-${a}` });
  const again = await admin.notify(input, { idempotencyKey: `k-${a}` });
  assert.equal(again.id, n1.id, 'idempotent retry returns the same notification');
  assert.equal(n1.bodyText, 'first line\nsecond');

  const sent = await admin.broadcast({ channels: [a, b], title: 'Two', body: '<b>bold</b><script>x()</script>' });
  assert.equal(sent.sent, 2);

  r = await sync.sync();
  assert.equal(r.added.length, 3);
  assert.equal(r.notifications.length, 3);
  assert.ok(r.notifications.every((n) => !n.body.includes('script')));
  assert.equal(r.pollAfter, 5);

  await admin.updateNotification(a, n1.id, { title: 'One!' });
  r = await sync.sync();
  assert.deepEqual(
    r.updated.map((n) => n.title),
    ['One!'],
  );

  await admin.deleteNotification(a, n1.id);
  r = await sync.sync();
  assert.deepEqual(r.removed, [n1.id]);

  assert.equal(await admin.clearChannel(b), 1);
  r = await sync.sync();
  assert.equal(r.removed.length, 1);
  assert.equal(r.notifications.length, 1);

  // Resume from saved state (different channel order is fine).
  const saved = JSON.parse(JSON.stringify(sync));
  const resumed = new FeedSync(reader, [b, a], { state: saved });
  assert.equal(resumed.notifications.length, 1);
  r = await resumed.sync();
  assert.equal(r.changed, false);
  assert.equal(r.notifications.length, 1);

  // Read helpers kept from v1.
  const page = await reader.getNotifications(a, { limit: 10 });
  assert.equal(page.data.length, 1);
  const all = [];
  for await (const n of reader.iterateNotifications(a)) all.push(n);
  assert.equal(all.length, 1);
  const merged = await reader.getNotificationsFromChannels([a, b]);
  assert.equal(merged.notifications.length, 1);
  assert.equal((await reader.getNotification(a, all[0].id)).id, all[0].id);

  // Management.
  const stats = await admin.getChannelStats(a);
  assert.equal(stats.total, 1);
  assert.ok((await admin.listChannels()).some((c) => c.name === a));
  assert.equal(await admin.deleteChannel(a), 1);
  r = await sync.sync();
  assert.equal(r.notifications.length, 0);
});

test('API errors carry code, status and details', { skip: !BASE }, async () => {
  const admin = new NotificationClient(BASE, { apiKey: KEY });
  await assert.rejects(admin.notify({ channel: 'BAD NAME', title: 't', body: 'b' }), (e) => {
    return e instanceof NotificationAPIError && e.code === 'INVALID_CHANNEL' && e.status === 400;
  });
  await assert.rejects(admin.notify({ channel: 'ok', title: '', body: 'b' }), (e) => {
    return e.code === 'INVALID_BODY' && e.details[0].path === 'title';
  });
  const wrongKey = new NotificationClient(BASE, { apiKey: 'nope-nope-nope' });
  await assert.rejects(wrongKey.listChannels(), (e) => e.status === 401);
});

test('watch() calls back and stops', { skip: !BASE }, async () => {
  const admin = new NotificationClient(BASE, { apiKey: KEY });
  const ch = uniq('js');
  await admin.notify({ channel: ch, title: 'Watched', body: 'x', format: 'text' });
  const sync = new NotificationClient(BASE).sync([ch]);
  const result = await new Promise((resolve, reject) => {
    const stop = sync.watch(
      (res) => {
        stop();
        resolve(res);
      },
      { onError: reject },
    );
  });
  assert.equal(result.notifications[0].title, 'Watched');
});

test('live() receives changes in real time', { skip: !BASE || typeof WebSocket !== 'function' }, async () => {
  const admin = new NotificationClient(BASE, { apiKey: KEY });
  const ch = uniq('jslive');
  await admin.notify({ channel: ch, title: 'Before', body: 'x', format: 'text' });
  const sync = new NotificationClient(BASE).sync([ch]);
  const results = [];
  const statuses = [];
  let resolveNext;
  const nextResult = () => new Promise((r) => (resolveNext = r));
  let pending = nextResult();
  const stop = sync.live(
    (r) => {
      results.push(r);
      resolveNext(r);
      pending = nextResult();
    },
    { onStatus: (s) => statuses.push(s) },
  );
  try {
    const first = await pending;
    assert.deepEqual(first.notifications.map((n) => n.title), ['Before']);
    const waitLive = pending;
    const n = await admin.notify({ channel: ch, title: 'Live!', body: 'y', format: 'text' });
    const live = await waitLive;
    assert.deepEqual(live.added.map((x) => x.id), [n.id]);
    const waitDelete = pending;
    await admin.deleteNotification(ch, n.id);
    assert.deepEqual((await waitDelete).removed, [n.id]);
    assert.ok(statuses.includes('live'));
  } finally {
    stop();
  }
});

test('private channels and scoped keys', { skip: !BASE }, async () => {
  const admin = new NotificationClient(BASE, { apiKey: KEY });
  const prefix = uniq('jsp');
  const ch = `${prefix}-a`;
  assert.equal((await admin.createChannel(ch, { visibility: 'private' })).visibility, 'private');
  await admin.notify({ channel: ch, title: 'Secret', body: 'x', format: 'text' });

  // Without a key the channel looks missing.
  const anon = new NotificationClient(BASE).sync([ch]);
  let r = await anon.sync();
  assert.equal(r.notifications.length, 0);
  assert.deepEqual(r.missing, [ch]);

  // A read-only key for every channel starting with the prefix.
  const { key, token } = await admin.createKey({ name: 'js e2e', scopes: ['read'], channels: [`${prefix}-*`] });
  assert.match(token, /^nmk_/);
  const reader = new NotificationClient(BASE, { apiKey: token });
  assert.deepEqual((await reader.session()).scopes, ['read']);
  const sync = reader.sync([ch]);
  r = await sync.sync();
  assert.deepEqual(r.notifications.map((n) => n.title), ['Secret']);
  assert.equal((await reader.getNotifications(ch)).data.length, 1);
  await assert.rejects(reader.notify({ channel: ch, title: 't', body: 'b' }), (e) => {
    return e.code === 'FORBIDDEN' && e.status === 403;
  });

  if (typeof WebSocket === 'function') {
    const liveSync = reader.sync([ch]);
    const first = await new Promise((resolve, reject) => {
      const stop = liveSync.live(
        (res) => {
          stop();
          resolve(res);
        },
        { onError: reject },
      );
    });
    assert.deepEqual(first.notifications.map((n) => n.title), ['Secret']);
  }

  // Public, then private again: readers without a key gain and lose the items.
  await admin.setChannelVisibility(ch, 'public');
  r = await anon.sync();
  assert.equal(r.notifications.length, 1);
  await admin.setChannelVisibility(ch, 'private');
  r = await anon.sync();
  assert.equal(r.notifications.length, 0);
  assert.equal(r.removed.length, 1);

  assert.ok((await admin.listKeys()).some((k) => k.id === key.id));
  assert.ok((await admin.revokeKey(key.id)).revokedAt);
  await assert.rejects(sync.sync(), (e) => e.code === 'UNAUTHORIZED' && e.status === 401);
});
