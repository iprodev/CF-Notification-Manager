import { exports } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { NotificationHub } from '../src/hub';
import { call, hubStub, send, uniq } from './helpers';

interface Live {
  ws: WebSocket;
  next(timeoutMs?: number): Promise<any>;
  none(waitMs?: number): Promise<void>;
}

async function connect(query: string): Promise<Live> {
  const res = await (exports as unknown as { default: Fetcher }).default.fetch(`https://test.local/ws?${query}`, {
    headers: { Upgrade: 'websocket' },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  ws.accept();
  const queue: any[] = [];
  const waiters: ((m: any) => void)[] = [];
  ws.addEventListener('message', (e) => {
    const msg = typeof e.data === 'string' && e.data !== 'pong' ? JSON.parse(e.data) : e.data;
    const w = waiters.shift();
    if (w) w(msg);
    else queue.push(msg);
  });
  return {
    ws,
    next(timeoutMs = 2000) {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('no message')), timeoutMs);
        waiters.push((m) => {
          clearTimeout(t);
          resolve(m);
        });
      });
    },
    async none(waitMs = 150) {
      await new Promise((r) => setTimeout(r, waitMs));
      expect(queue).toHaveLength(0);
    },
  };
}

describe('/ws real-time', () => {
  it('rejects plain HTTP and invalid channels', async () => {
    const plain = await call('GET', '/ws?channels=a', { token: null });
    expect(plain.status).toBe(426);
    expect(plain.json.error.code).toBe('UPGRADE_REQUIRED');
    const bad = await (exports as unknown as { default: Fetcher }).default.fetch('https://test.local/ws?channels=BAD', {
      headers: { Upgrade: 'websocket' },
    });
    expect(bad.status).toBe(400);
  });

  it('sends a snapshot, then pushes creates, edits, deletes and clears', async () => {
    const a = uniq();
    const first = await send(a, { title: 'before' });
    const live = await connect(`channels=${a}`);

    const sync = await live.next();
    expect(sync.type).toBe('sync');
    expect(sync.data.items.map((n: any) => n.id)).toEqual([first.id]);
    expect(sync.meta.hasMore).toBe(false);

    const n = await send(a, { title: 'live' });
    let msg = await live.next();
    expect(msg.type).toBe('changes');
    expect(msg.data.items.map((x: any) => x.title)).toEqual(['live']);
    expect(Number(msg.meta.cursor)).toBeGreaterThan(Number(sync.meta.cursor));

    await call('PATCH', `/notifications/${a}/${n.id}`, { body: { title: 'edited' } });
    msg = await live.next();
    expect(msg.data.items[0].title).toBe('edited');

    await call('DELETE', `/notifications/${a}/${n.id}`);
    msg = await live.next();
    expect(msg.data.deleted).toEqual([{ channel: a, id: n.id, reason: 'deleted' }]);

    await call('DELETE', `/notifications/${a}`);
    msg = await live.next();
    expect(msg.data.cleared).toEqual([{ channel: a, reason: 'cleared' }]);

    await call('DELETE', `/channels/${a}`);
    msg = await live.next();
    expect(msg.data.cleared).toEqual([{ channel: a, reason: 'channel_deleted' }]);
    live.ws.close();
  });

  it('only delivers channels the socket follows, including more than 10 channels', async () => {
    const many = Array.from({ length: 12 }, () => uniq('m'));
    const other = uniq('o');
    const live = await connect(`channels=${many.join(',')}`);
    expect((await live.next()).type).toBe('sync');

    await send(other);
    await send(many[11]!, { title: 'twelfth' });
    const msg = await live.next();
    expect(msg.data.items.map((n: any) => n.title)).toEqual(['twelfth']);
    await live.none();
    live.ws.close();
  });

  it('catches up from a cursor on reconnect', async () => {
    const a = uniq();
    const first = await connect(`channels=${a}`);
    const cursor = (await first.next()).meta.cursor;
    first.ws.close();

    const missed = await send(a, { title: 'missed' });
    const again = await connect(`channels=${a}&since=${cursor}`);
    const sync = await again.next();
    expect(sync.data.items.map((n: any) => n.id)).toEqual([missed.id]);
    again.ws.close();
  });

  it('batches a broadcast and evictions into one ordered message', async () => {
    const a = uniq();
    const b = uniq();
    const live = await connect(`channels=${a},${b}`);
    await live.next();
    await call('POST', '/broadcast', { body: { channels: [a, b], title: 'both', body: 'x' } });
    const msg = await live.next();
    expect(msg.data.items).toHaveLength(2);
    live.ws.close();
  });

  it('pushes expirations from the purge', async () => {
    const a = uniq();
    const n = await send(a, { ttl: 60 });
    const live = await connect(`channels=${a}`);
    await live.next();
    await runInDurableObject(hubStub(), (instance: NotificationHub, state) => {
      state.storage.sql.exec('UPDATE notifications SET expires_at = ? WHERE id = ?', Date.now() - 1, n.id);
      instance.purge(Date.now());
    });
    const msg = await live.next();
    expect(msg.data.deleted).toEqual([{ channel: a, id: n.id, reason: 'expired' }]);
    live.ws.close();
  });

  it('answers the "ping" heartbeat', async () => {
    const live = await connect(`channels=${uniq()}`);
    await live.next();
    live.ws.send('ping');
    expect(await live.next()).toBe('pong');
    live.ws.close();
  });
});
