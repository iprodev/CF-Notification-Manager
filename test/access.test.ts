import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { NotificationHub } from '../src/hub';
import { clearPrincipalCache } from '../src/lib/auth';
import { sha256Hex } from '../src/lib/crypto';
import { call, connect, hubStub, send, uniq } from './helpers';

async function createKey(body: Record<string, unknown>): Promise<{ id: string; token: string }> {
  const res = await call('POST', '/keys', { body: { name: 'test key', ...body } });
  expect(res.status, res.text).toBe(201);
  expect(res.json.data.token).toMatch(/^nmk_[A-Za-z0-9_-]{32}$/);
  return { id: res.json.data.key.id, token: res.json.data.token };
}

async function privateChannel(prefix = 'priv'): Promise<string> {
  const name = uniq(prefix);
  const res = await call('POST', '/channels', { body: { name, visibility: 'private' } });
  expect(res.status).toBe(201);
  expect(res.json.data.visibility).toBe('private');
  return name;
}

describe('API keys', () => {
  it('can only be managed with the master key or a panel session', async () => {
    expect((await call('GET', '/keys', { token: null })).status).toBe(401);
    const { token } = await createKey({ scopes: ['read', 'publish', 'manage'], channels: ['*'] });
    for (const [method, path] of [
      ['GET', '/keys'],
      ['POST', '/keys'],
      ['DELETE', '/keys/key_abcdefgh'],
    ] as const) {
      const res = await call(method, path, { token, body: method === 'POST' ? { name: 'x' } : undefined });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.json.error.code).toBe('FORBIDDEN');
    }
  });

  it('validates scopes, channel patterns and expiry', async () => {
    const bad = [
      { name: 'x', scopes: [], channels: ['*'] },
      { name: 'x', scopes: ['admin'], channels: ['*'] },
      { name: 'x', scopes: ['read'], channels: [] },
      { name: 'x', scopes: ['read'], channels: ['UPPER'] },
      { name: 'x', scopes: ['read'], channels: ['a*b'] },
      { name: 'x', scopes: ['read'], channels: ['*'], expiresInDays: 0 },
      { name: '', scopes: ['read'], channels: ['*'] },
      { name: 'x', scopes: ['read'], channels: ['*'], extra: true },
    ];
    for (const body of bad) {
      const res = await call('POST', '/keys', { body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('lists keys without their tokens and stores only a hash', async () => {
    const { id, token } = await createKey({
      name: 'listed',
      scopes: ['read', 'read'],
      channels: ['a-*', 'b'],
      expiresInDays: 30,
    });
    const res = await call('GET', '/keys');
    const key = res.json.data.find((k: { id: string }) => k.id === id);
    expect(key).toMatchObject({ name: 'listed', scopes: ['read'], channels: ['a-*', 'b'], hint: token.slice(-4) });
    expect(key.expiresAt).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    expect(res.text).not.toContain(token);

    const hash = await sha256Hex(token);
    await runInDurableObject(hubStub(), async (_i: NotificationHub, state) => {
      const row = state.storage.sql.exec('SELECT token_hash FROM api_keys WHERE id = ?', id).one();
      expect(row.token_hash).toBe(hash);
    });
  });

  it('describes a key through /auth/session', async () => {
    const { id, token } = await createKey({ name: 'me', scopes: ['publish'], channels: ['shop-*'] });
    const res = await call('GET', '/auth/session', { token });
    expect(res.status).toBe(200);
    expect(res.json.data).toMatchObject({ via: 'key', admin: false, keyId: id, scopes: ['publish'] });
    const admin = await call('GET', '/auth/session');
    expect(admin.json.data).toMatchObject({ via: 'api_key', admin: true });
  });

  it('rejects unknown, revoked and expired keys', async () => {
    expect((await call('GET', '/auth/session', { token: 'nmk_doesnotexist' })).status).toBe(401);

    const { id, token } = await createKey({ scopes: ['publish'], channels: ['*'] });
    const ch = uniq('rev');
    expect((await call('POST', '/notify', { token, body: { channel: ch, title: 't', body: 'b' } })).status).toBe(201);
    const revoked = await call('DELETE', `/keys/${id}`);
    expect(revoked.status).toBe(200);
    expect(revoked.json.data.revokedAt).toBeTypeOf('number');
    clearPrincipalCache(); // other isolates may keep a resolved key for up to 60 s
    expect((await call('POST', '/notify', { token, body: { channel: ch, title: 't', body: 'b' } })).status).toBe(401);
    expect((await call('DELETE', `/keys/${id}`)).status).toBe(200); // idempotent
    expect((await call('DELETE', '/keys/key_unknown123')).status).toBe(404);

    const expired = 'nmk_expired-key-for-tests-000000000000';
    await runInDurableObject(hubStub(), async (instance: NotificationHub) => {
      await instance.createKey({
        id: 'key_expired01',
        name: 'old',
        tokenHash: await sha256Hex(expired),
        hint: 'xxxx',
        scopes: ['read'],
        channels: ['*'],
        expiresAt: Date.now() - 1000,
      });
    });
    expect((await call('GET', '/feed?channels=a', { token: expired })).status).toBe(401);
  });
});

describe('scopes', () => {
  it('limits publishing to matching channels', async () => {
    const { token } = await createKey({ scopes: ['publish'], channels: ['shop-*', 'exact'] });
    const ok = await call('POST', '/notify', { token, body: { channel: 'shop-42', title: 't', body: 'b' } });
    expect(ok.status).toBe(201);
    expect((await call('POST', '/notify', { token, body: { channel: 'exact', title: 't', body: 'b' } })).status).toBe(
      201,
    );
    const denied = await call('POST', '/notify', { token, body: { channel: 'other', title: 't', body: 'b' } });
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe('FORBIDDEN');
    const exactPrefix = await call('POST', '/notify', { token, body: { channel: 'exact-2', title: 't', body: 'b' } });
    expect(exactPrefix.status).toBe(403);

    const broadcast = await call('POST', '/broadcast', {
      token,
      body: { channels: ['shop-1', 'other'], title: 't', body: 'b' },
    });
    expect(broadcast.status).toBe(403);

    // Edit and delete need publish on the notification's channel.
    const id = ok.json.data.id;
    expect((await call('PATCH', `/notifications/shop-42/${id}`, { token, body: { title: 'x' } })).status).toBe(200);
    expect((await call('DELETE', `/notifications/shop-42/${id}`, { token })).status).toBe(200);
    // Managing channels needs the manage scope.
    expect((await call('DELETE', '/notifications/shop-42', { token })).status).toBe(403);
    expect((await call('GET', '/channels', { token })).status).toBe(403);
  });

  it('broadcasts "all" only to channels the key may publish to', async () => {
    const prefix = uniq('bc');
    const mine = [`${prefix}-a`, `${prefix}-b`];
    for (const ch of [...mine, uniq('notmine')]) await call('POST', '/channels', { body: { name: ch } });
    const { token } = await createKey({ scopes: ['publish'], channels: [`${prefix}-*`] });
    const res = await call('POST', '/broadcast', { token, body: { all: true, title: 't', body: 'b' } });
    expect(res.status).toBe(200);
    expect(res.json.data.channels.sort()).toEqual(mine);
  });

  it('limits channel management to matching channels', async () => {
    const prefix = uniq('mg');
    await call('POST', '/channels', { body: { name: `${prefix}-a` } });
    await call('POST', '/channels', { body: { name: uniq('elsewhere') } });
    const { token } = await createKey({ scopes: ['manage'], channels: [`${prefix}-*`] });

    const list = await call('GET', '/channels', { token });
    expect(list.status).toBe(200);
    expect(list.json.data.map((c: { name: string }) => c.name)).toEqual([`${prefix}-a`]);

    expect((await call('POST', '/channels', { token, body: { name: `${prefix}-b` } })).status).toBe(201);
    expect((await call('POST', '/channels', { token, body: { name: 'nope-x' } })).status).toBe(403);
    expect((await call('PATCH', `/channels/${prefix}-b`, { token, body: { visibility: 'private' } })).status).toBe(200);
    expect((await call('GET', `/channels/${prefix}-b/stats`, { token })).json.data.visibility).toBe('private');
    expect((await call('DELETE', `/channels/${prefix}-b`, { token })).status).toBe(200);
    expect((await call('DELETE', '/channels/nope-x', { token })).status).toBe(403);
  });
});

describe('private channels', () => {
  it('are created public by default', async () => {
    const ch = uniq('pub');
    const n = await send(ch);
    expect((await call('GET', `/channels/${ch}/stats`)).json.data.visibility).toBe('public');
    expect((await call('GET', `/notifications/${ch}/${n.id}`, { token: null })).status).toBe(200);
  });

  it('are hidden from readers without access', async () => {
    const ch = await privateChannel();
    const n = await send(ch);
    const other = await createKey({ scopes: ['read'], channels: ['something-else'] });
    const publisher = await createKey({ scopes: ['publish'], channels: ['*'] });

    for (const token of [null, other.token, publisher.token]) {
      const feed = await call('GET', `/feed?channels=${ch}`, { token });
      expect(feed.status).toBe(200);
      expect(feed.json.data.items).toEqual([]);
      expect(feed.json.meta.missing).toEqual([ch]);
      expect((await call('GET', `/notifications/${ch}`, { token })).status).toBe(404);
      expect((await call('GET', `/notifications/${ch}/${n.id}`, { token })).status).toBe(404);
    }
  });

  it('are readable with a matching read key, a manage key, the master key or a session', async () => {
    const ch = await privateChannel('team');
    const n = await send(ch);
    const reader = await createKey({ scopes: ['read'], channels: ['team-*'] });
    const manager = await createKey({ scopes: ['manage'], channels: [ch] });
    const login = await call('POST', '/auth/login', {
      token: null,
      body: { username: 'admin', password: 'test-password-123' },
      ip: '203.0.113.77',
    });
    for (const token of [reader.token, manager.token, 'test-api-key-123', login.json.data.token]) {
      const feed = await call('GET', `/feed?channels=${ch}`, { token });
      expect(feed.json.data.items.map((i: { id: string }) => i.id)).toEqual([n.id]);
      expect(feed.json.meta.missing).toEqual([]);
      expect((await call('GET', `/notifications/${ch}`, { token })).json.data).toHaveLength(1);
      expect((await call('GET', `/notifications/${ch}/${n.id}`, { token })).status).toBe(200);
    }
    // ?token= works too (browsers cannot set headers on WebSockets).
    const viaQuery = await call('GET', `/feed?channels=${ch}&token=${reader.token}`, { token: null });
    expect(viaQuery.json.data.items).toHaveLength(1);
  });

  it('rejects invalid tokens on reads instead of treating them as anonymous', async () => {
    for (const token of ['nmk_unknown', 'nms_unknown', 'garbage']) {
      const res = await call('GET', '/feed?channels=a', { token });
      expect(res.status, token).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
    }
  });

  it('drop out of incremental syncs when made private and come back when made public', async () => {
    const ch = uniq('flip');
    const n = await send(ch);
    const first = await call('GET', `/feed?channels=${ch}`, { token: null });
    expect(first.json.data.items).toHaveLength(1);
    const cursor = first.json.meta.cursor;

    expect((await call('PATCH', `/channels/${ch}`, { body: { visibility: 'private' } })).json.data.visibility).toBe(
      'private',
    );
    const hidden = await call('GET', `/feed?channels=${ch}&since=${cursor}`, { token: null });
    expect(hidden.json.meta.missing).toEqual([ch]);
    expect(hidden.json.data.items).toEqual([]);

    await call('PATCH', `/channels/${ch}`, { body: { visibility: 'public' } });
    const back = await call('GET', `/feed?channels=${ch}&since=${hidden.json.meta.cursor}`, { token: null });
    expect(back.json.meta.missing).toEqual([]);
    expect(back.json.data.items.map((i: { id: string }) => i.id)).toEqual([n.id]);
    const after = await call('GET', `/feed?channels=${ch}&since=${back.json.meta.cursor}`, { token: null });
    expect(after.json.data.items).toEqual([]);
  });

  it('rejects an unknown visibility and a missing channel', async () => {
    const ch = uniq('vis');
    await call('POST', '/channels', { body: { name: ch } });
    expect((await call('PATCH', `/channels/${ch}`, { body: { visibility: 'secret' } })).status).toBe(400);
    expect((await call('PATCH', `/channels/${uniq('none')}`, { body: { visibility: 'private' } })).status).toBe(404);
    expect((await call('PATCH', `/channels/${ch}`, { token: null, body: { visibility: 'private' } })).status).toBe(401);
  });
});

describe('private channels over WebSocket', () => {
  it('needs a token that can read the channel', async () => {
    const ch = await privateChannel('wsp');
    await send(ch);
    const { token } = await createKey({ scopes: ['read'], channels: ['wsp-*'] });

    const anon = await connect(`channels=${ch}`);
    const anonSync = await anon.next();
    expect(anonSync.data.items).toEqual([]);
    expect(anonSync.meta.missing).toEqual([ch]);

    const reader = await connect(`channels=${ch}&token=${token}`);
    expect((await reader.next()).data.items).toHaveLength(1);
    const viaHeader = await connect(`channels=${ch}`, { Authorization: `Bearer ${token}` });
    expect((await viaHeader.next()).data.items).toHaveLength(1);

    await send(ch, { title: 'live' });
    expect((await reader.next()).data.items[0].title).toBe('live');
    expect((await viaHeader.next()).data.items[0].title).toBe('live');
    await anon.none();

    await expect(connect(`channels=${ch}&token=nmk_invalid`)).rejects.toThrow(/401/);
    for (const s of [anon, reader, viaHeader]) s.ws.close();
  });

  it('tells followers that lose access, and resends items when the channel opens again', async () => {
    const ch = uniq('wsflip');
    await send(ch);
    const { token } = await createKey({ scopes: ['read'], channels: [ch] });
    const anon = await connect(`channels=${ch}`);
    const reader = await connect(`channels=${ch}&token=${token}`);
    expect((await anon.next()).data.items).toHaveLength(1);
    expect((await reader.next()).data.items).toHaveLength(1);

    await call('PATCH', `/channels/${ch}`, { body: { visibility: 'private' } });
    expect((await anon.next()).data.cleared).toEqual([{ channel: ch, reason: 'access_revoked' }]);
    await reader.none();

    await send(ch, { title: 'secret' });
    expect((await reader.next()).data.items[0].title).toBe('secret');
    await anon.none();

    await call('PATCH', `/channels/${ch}`, { body: { visibility: 'public' } });
    const reopened = await anon.next();
    expect(reopened.data.items.map((i: { title: string }) => i.title).sort()).toEqual(['Title', 'secret']);
    anon.ws.close();
    reader.ws.close();
  });

  it('closes sockets of a revoked key with code 4001', async () => {
    const ch = await privateChannel('wsrev');
    const { id, token } = await createKey({ scopes: ['read'], channels: [ch] });
    const live = await connect(`channels=${ch}&token=${token}`);
    await live.next();
    await call('DELETE', `/keys/${id}`);
    expect((await live.closed).code).toBe(4001);
  });

  it('closes panel sockets on logout', async () => {
    const login = await call('POST', '/auth/login', {
      token: null,
      body: { username: 'admin', password: 'test-password-123' },
      ip: '203.0.113.78',
    });
    const session = login.json.data.token;
    const live = await connect(`channels=${uniq('any')}&token=${session}`);
    await live.next();
    expect((await call('POST', '/auth/logout', { token: session })).json.data.loggedOut).toBe(true);
    expect((await live.closed).code).toBe(4001);
    expect((await call('GET', '/auth/session', { token: session })).status).toBe(401);
  });
});
