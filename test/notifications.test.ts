import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { NotificationHub } from '../src/hub';
import { call, hubStub, send, uniq } from './helpers';

describe('listing and pagination', () => {
  it('does not repeat or skip items when new ones arrive between pages (desc)', async () => {
    const channel = uniq();
    for (let i = 1; i <= 5; i++) await send(channel, { title: `n${i}` });
    const p1 = await call('GET', `/notifications/${channel}?limit=2`);
    expect(p1.json.data.map((n: any) => n.title)).toEqual(['n5', 'n4']);
    await send(channel, { title: 'NEW' });
    const p2 = await call('GET', `/notifications/${channel}?limit=2&cursor=${p1.json.meta.cursor}`);
    expect(p2.json.data.map((n: any) => n.title)).toEqual(['n3', 'n2']);
    const p3 = await call('GET', `/notifications/${channel}?limit=2&cursor=${p2.json.meta.cursor}`);
    expect(p3.json.data.map((n: any) => n.title)).toEqual(['n1']);
    expect(p3.json.meta.hasMore).toBe(false);
    expect(p3.json.meta.cursor).toBeUndefined();
  });

  it('pages ascending and filters by type with an accurate hasMore', async () => {
    const channel = uniq();
    await send(channel, { title: 'a', type: 'error' });
    await send(channel, { title: 'b', type: 'info' });
    await send(channel, { title: 'c', type: 'error' });
    await send(channel, { title: 'd', type: 'info' });
    const asc = await call('GET', `/notifications/${channel}?order=asc&limit=10`);
    expect(asc.json.data.map((n: any) => n.title)).toEqual(['a', 'b', 'c', 'd']);
    const errors = await call('GET', `/notifications/${channel}?type=error&limit=2`);
    expect(errors.json.data.map((n: any) => n.title)).toEqual(['c', 'a']);
    expect(errors.json.meta.hasMore).toBe(false);
  });

  it('returns 404 for unknown channels and notifications', async () => {
    expect((await call('GET', `/notifications/${uniq()}`, { token: null })).status).toBe(404);
    const channel = uniq();
    await send(channel);
    expect((await call('GET', `/notifications/${channel}/does-not-exist`, { token: null })).status).toBe(404);
  });
});

describe('counters', () => {
  it('stays exact under concurrent sends', async () => {
    const channel = uniq();
    await Promise.all(Array.from({ length: 20 }, (_, i) => send(channel, { title: `r${i}` })));
    const stats = await call('GET', `/channels/${channel}/stats`);
    expect(stats.json.data.total).toBe(20);
    const list = await call('GET', '/channels');
    const ch = list.json.data.find((c: any) => c.name === channel);
    expect(ch.totalSent).toBe(20);
  });

  it('tracks type changes and deletions', async () => {
    const channel = uniq();
    const a = await send(channel, { type: 'info' });
    await send(channel, { type: 'error' });
    await call('PATCH', `/notifications/${channel}/${a.id}`, { body: { type: 'warning' } });
    let stats = (await call('GET', `/channels/${channel}/stats`)).json.data;
    expect(stats.byType).toEqual({ info: 0, success: 0, warning: 1, error: 1 });
    await call('DELETE', `/notifications/${channel}/${a.id}`);
    stats = (await call('GET', `/channels/${channel}/stats`)).json.data;
    expect(stats.total).toBe(1);
  });

  it('evicts the oldest notifications above the per-channel limit', async () => {
    const channel = uniq();
    const content = { title: 't', body: 'b', bodyText: 'b', type: 'info' as const };
    await runInDurableObject(hubStub(), async (instance: NotificationHub) => {
      for (let i = 0; i < 5; i++) {
        await instance.publish({
          channels: [channel],
          content: { ...content, title: `t${i}` },
          ttlSeconds: 3600,
          maxPerChannel: 3,
        });
      }
    });
    const list = await call('GET', `/notifications/${channel}?order=asc`);
    expect(list.json.data.map((n: any) => n.title)).toEqual(['t2', 't3', 't4']);
  });
});

describe('editing', () => {
  it('patches fields, sanitizes new bodies and keeps createdAt', async () => {
    const channel = uniq();
    const n = await send(channel, { data: { a: 1 }, url: 'https://example.com' });
    const res = await call('PATCH', `/notifications/${channel}/${n.id}`, {
      body: { title: 'New', body: '<p>x<img src=x onerror=alert(1)></p>', data: null, url: null },
    });
    expect(res.status).toBe(200);
    expect(res.json.data.title).toBe('New');
    expect(res.json.data.body).toBe('<p>x<img></p>');
    expect(res.json.data.data).toBeUndefined();
    expect(res.json.data.url).toBeUndefined();
    expect(res.json.data.createdAt).toBe(n.createdAt);
    expect(res.json.data.updatedAt).toBeGreaterThanOrEqual(n.updatedAt);
    expect(res.json.data.expiresAt).toBe(n.expiresAt);
  });

  it('requires at least one field', async () => {
    const channel = uniq();
    const n = await send(channel);
    expect((await call('PATCH', `/notifications/${channel}/${n.id}`, { body: {} })).status).toBe(400);
    expect((await call('PATCH', `/notifications/${channel}/${n.id}`, { body: { format: 'text' } })).status).toBe(400);
  });
});

describe('channels', () => {
  it('creates idempotently, clears and deletes', async () => {
    const channel = uniq();
    const first = await call('POST', '/channels', { body: { name: channel } });
    expect(first.status).toBe(201);
    const again = await call('POST', '/channels', { body: { name: channel } });
    expect(again.status).toBe(200);
    expect(again.json.meta.created).toBe(false);
    await send(channel);
    await send(channel);
    expect((await call('DELETE', `/notifications/${channel}`)).json.data.deleted).toBe(2);
    expect((await call('GET', `/channels/${channel}/stats`)).json.data.total).toBe(0);
    await send(channel);
    const del = await call('DELETE', `/channels/${channel}`);
    expect(del.json.data).toEqual({ deleted: true, notificationsRemoved: 1 });
    expect((await call('GET', `/notifications/${channel}`)).status).toBe(404);
  });
});

describe('broadcast', () => {
  it('requires explicit channels or all:true', async () => {
    const none = await call('POST', '/broadcast', { body: { title: 't', body: 'b' } });
    expect(none.status).toBe(400);
    const empty = await call('POST', '/broadcast', { body: { channels: [], title: 't', body: 'b' } });
    expect(empty.status).toBe(400);
    const both = await call('POST', '/broadcast', { body: { channels: ['a'], all: true, title: 't', body: 'b' } });
    expect(both.status).toBe(400);
  });

  it('removes duplicate channel names', async () => {
    const a = uniq();
    const res = await call('POST', '/broadcast', { body: { channels: [a, a, a], title: 't', body: 'b' } });
    expect(res.json.data.sent).toBe(1);
    expect(res.json.data.notifications[0].channel).toBe(a);
  });

  it('sends to every channel with all:true', async () => {
    const a = uniq();
    await call('POST', '/channels', { body: { name: a } });
    const res = await call('POST', '/broadcast', { body: { all: true, title: 'everyone', body: 'b' } });
    expect(res.json.data.channels).toContain(a);
  });
});

describe('idempotency', () => {
  it('replays the same result for a repeated key and rejects a changed body', async () => {
    const channel = uniq();
    const key = `k-${channel}`;
    const body = { channel, title: 't', body: 'b' };
    const first = await call('POST', '/notify', { body, headers: { 'Idempotency-Key': key } });
    const second = await call('POST', '/notify', { body, headers: { 'Idempotency-Key': key } });
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.headers.get('idempotency-replayed')).toBe('true');
    expect(second.json.data.id).toBe(first.json.data.id);
    expect((await call('GET', `/channels/${channel}/stats`)).json.data.total).toBe(1);
    const changed = await call('POST', '/notify', {
      body: { ...body, title: 'other' },
      headers: { 'Idempotency-Key': key },
    });
    expect(changed.status).toBe(409);
  });
});

describe('expiry', () => {
  it('hides expired notifications immediately and purges them in the alarm', async () => {
    const channel = uniq();
    const n = await send(channel, { ttl: 60 });
    const stub = hubStub();
    await runInDurableObject(stub, (_instance: NotificationHub, state) => {
      state.storage.sql.exec('UPDATE notifications SET expires_at = ? WHERE id = ?', Date.now() - 1, n.id);
    });
    expect((await call('GET', `/notifications/${channel}/${n.id}`)).status).toBe(404);
    expect((await call('GET', `/notifications/${channel}`)).json.data).toHaveLength(0);

    await runInDurableObject(stub, async (instance: NotificationHub, state) => {
      await state.storage.setAlarm(Date.now() + 60_000);
      void instance;
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const stats = (await call('GET', `/channels/${channel}/stats`)).json.data;
    expect(stats.total).toBe(0);
  });
});
