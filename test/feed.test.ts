import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { NotificationHub } from '../src/hub';
import { call, hubStub, send, uniq } from './helpers';

async function feed(query: string) {
  const res = await call('GET', `/feed?${query}`, { token: null });
  expect(res.status, res.text).toBe(200);
  return res.json;
}

describe('/feed', () => {
  it('returns a snapshot first, then only changes since the cursor', async () => {
    const a = uniq();
    const b = uniq();
    await send(a, { title: 'a1' });
    await send(b, { title: 'b1' });

    const first = await feed(`channels=${a},${b}`);
    expect(first.data.items.map((n: any) => n.title).sort()).toEqual(['a1', 'b1']);
    expect(first.meta.pollAfter).toBe(60);
    expect(first.meta.reset).toBe(false);

    const idle = await feed(`channels=${a},${b}&since=${first.meta.cursor}`);
    expect(idle.data.items).toHaveLength(0);
    expect(idle.meta.hasMore).toBe(false);

    const n2 = await send(a, { title: 'a2' });
    const next = await feed(`channels=${a},${b}&since=${idle.meta.cursor}`);
    expect(next.data.items.map((n: any) => n.id)).toEqual([n2.id]);
    expect(Number(next.meta.cursor)).toBeGreaterThan(Number(idle.meta.cursor));
  });

  it('reports edits, deletions, clears and missing channels', async () => {
    const a = uniq();
    const b = uniq();
    const x = await send(a, { title: 'x' });
    const y = await send(a, { title: 'y' });
    await send(b, { title: 'z' });
    const start = (await feed(`channels=${a},${b}`)).meta.cursor;

    await call('PATCH', `/notifications/${a}/${x.id}`, { body: { title: 'x2' } });
    await call('DELETE', `/notifications/${a}/${y.id}`);
    await call('DELETE', `/notifications/${b}`);

    const res = await feed(`channels=${a},${b},${uniq('ghost')}&since=${start}`);
    expect(res.data.items.map((n: any) => n.title)).toEqual(['x2']);
    expect(res.data.deleted).toEqual([{ channel: a, id: y.id, reason: 'deleted' }]);
    expect(res.data.cleared).toEqual([{ channel: b, reason: 'cleared' }]);
    expect(res.meta.missing).toHaveLength(1);
  });

  it('pages large change sets with hasMore and pollAfter 0', async () => {
    const a = uniq();
    const start = (await feed(`channels=${a}`)).meta.cursor;
    for (let i = 0; i < 5; i++) await send(a, { title: `p${i}` });
    const p1 = await feed(`channels=${a}&since=${start}&limit=3`);
    expect(p1.data.items).toHaveLength(3);
    expect(p1.meta.hasMore).toBe(true);
    expect(p1.meta.pollAfter).toBe(0);
    const p2 = await feed(`channels=${a}&since=${p1.meta.cursor}&limit=3`);
    expect(p2.data.items).toHaveLength(2);
    expect(p2.meta.hasMore).toBe(false);
    const titles = [...p1.data.items, ...p2.data.items].map((n: any) => n.title).sort();
    expect(titles).toEqual(['p0', 'p1', 'p2', 'p3', 'p4']);
  });

  it('reports expired notifications after the purge', async () => {
    const a = uniq();
    const n = await send(a, { ttl: 60 });
    const start = (await feed(`channels=${a}`)).meta.cursor;
    await runInDurableObject(hubStub(), (instance: NotificationHub, state) => {
      state.storage.sql.exec('UPDATE notifications SET expires_at = ? WHERE id = ?', Date.now() - 1, n.id);
      instance.purge(Date.now());
    });
    const res = await feed(`channels=${a}&since=${start}`);
    expect(res.data.deleted).toEqual([{ channel: a, id: n.id, reason: 'expired' }]);
  });

  it('asks for a full resync when the cursor is from the future', async () => {
    const a = uniq();
    await send(a);
    const res = await feed(`channels=${a}&since=999999999999`);
    expect(res.meta.reset).toBe(true);
    expect(res.data.items).toHaveLength(1);
  });

  it('validates parameters', async () => {
    expect((await call('GET', '/feed', { token: null })).json.error.code).toBe('INVALID_QUERY');
    expect((await call('GET', '/feed?channels=BAD', { token: null })).json.error.code).toBe('INVALID_CHANNEL');
    expect((await call('GET', '/feed?channels=a&since=-1', { token: null })).status).toBe(400);
    const many = Array.from({ length: 51 }, (_, i) => `c${i}`).join(',');
    expect((await call('GET', `/feed?channels=${many}`, { token: null })).status).toBe(400);
  });
});
