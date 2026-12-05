import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NotificationHub } from '../src/hub';
import { base64UrlEncode } from '../src/lib/crypto';
import { call, hubStub, send, uniq } from './helpers';
import { deliver, outbound, type Sent } from './push-helpers';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_URL = 'https://fcm.googleapis.com/v1/projects/test-project/messages:send';
const fcmToken = () => `dev${crypto.randomUUID().replace(/-/g, '')}:APA91b${'x'.repeat(120)}`;

afterEach(() => {
  vi.restoreAllMocks();
});

async function browserSubscription(channels: string[]) {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  const subscription = {
    endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`,
    keys: { p256dh: base64UrlEncode(raw), auth: base64UrlEncode(crypto.getRandomValues(new Uint8Array(16))) },
  };
  const res = await call('POST', '/push/subscriptions', { token: null, body: { subscription, channels } });
  expect(res.status, res.text).toBe(201);
  return subscription.endpoint;
}

const unregistered = () =>
  Response.json(
    {
      error: {
        code: 404,
        status: 'NOT_FOUND',
        details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }],
      },
    },
    { status: 404 },
  );

function report(channel: string, id: string, token?: string | null) {
  return call('GET', `/notifications/${channel}/${id}/delivery`, { token });
}

function opened(channel: string, id: string, body?: unknown, token: string | null = null) {
  return call('POST', `/notifications/${channel}/${id}/opened`, { token, body });
}

describe('delivery reports', () => {
  it('counts messages per transport', async () => {
    const channel = uniq('dlv');
    const good = fcmToken();
    const gone = fcmToken();
    const mock = await outbound((req: Sent) => {
      if (req.url === TOKEN_URL) return Response.json({ access_token: 'ya29.t', expires_in: 3599 });
      if (req.url === SEND_URL) return req.json.message.token === gone ? unregistered() : Response.json({ name: 'm' });
      if (req.url.includes('api.telegram.org')) {
        if (req.url.endsWith('/getChat')) return Response.json({ ok: true, result: { id: -100123, type: 'group' } });
        return Response.json({ ok: true, result: { message_id: 1 } });
      }
      return new Response(null, { status: 201 }); // Web Push service
    });
    const endpoint = await browserSubscription([channel]);
    await call('POST', '/push/devices', {
      token: null,
      body: { token: good, platform: 'android', channels: [channel] },
    });
    await call('POST', '/push/devices', { token: null, body: { token: gone, platform: 'ios', channels: [channel] } });
    expect((await call('POST', '/telegram/subscriptions', { body: { channel, chatId: '-100123' } })).status).toBe(201);

    const n = await send(channel);
    await deliver();
    expect(mock.sent.filter((s) => s.url === endpoint)).toHaveLength(1);

    const r = (await report(channel, n.id)).json.data;
    expect(r).toMatchObject({
      notificationId: n.id,
      channel,
      status: 'done',
      totals: { sent: 3, failed: 0, removed: 1, retrying: 0, opened: 0 },
    });
    expect(r.transports.webPush).toEqual({ sent: 1, failed: 0, removed: 0, retrying: 0, opened: 0 });
    expect(r.transports.fcm).toMatchObject({ sent: 1, removed: 1 });
    expect(r.transports.telegram).toMatchObject({ sent: 1 });
    expect(r.transports.webhooks).toMatchObject({ sent: 0 });

    // The counters go away with the notification.
    await call('DELETE', `/notifications/${channel}/${n.id}`);
    const rows = await runInDurableObject(hubStub(), async (instance: NotificationHub) =>
      (instance as unknown as { sql: SqlStorage }).sql
        .exec('SELECT COUNT(*) AS n FROM deliveries WHERE notification_id = ?', n.id)
        .one(),
    );
    expect(rows.n).toBe(0);
    expect((await report(channel, n.id)).status).toBe(404);
  });

  it('counts messages that fail after the last retry', async () => {
    const channel = uniq('dlv');
    let calls = 0;
    await outbound((req: Sent) => {
      if (req.url === TOKEN_URL) return Response.json({ access_token: 'ya29.t', expires_in: 3599 });
      calls++;
      return Response.json({ error: { code: 503, status: 'UNAVAILABLE' } }, { status: 503 });
    });
    await call('POST', '/push/devices', {
      token: null,
      body: { token: fcmToken(), platform: 'android', channels: [channel] },
    });
    const n = await send(channel);
    const now = Date.now();
    await deliver(now);
    expect((await report(channel, n.id)).json.data).toMatchObject({
      status: 'sending',
      transports: { fcm: { retrying: 1, failed: 0 } },
    });
    for (const later of [31_000, 92_000, 213_000, 454_000]) await deliver(now + later);
    expect(calls).toBe(5);
    expect((await report(channel, n.id)).json.data).toMatchObject({
      status: 'done',
      totals: { sent: 0, failed: 1, retrying: 0 },
    });
  });

  it('needs publish access to the channel', async () => {
    const channel = uniq('dlv');
    const n = await send(channel);
    expect((await report(channel, n.id, null)).status).toBe(401);
    const other = (
      await call('POST', '/keys', { body: { name: 'p', scopes: ['publish'], channels: ['someone-else'] } })
    ).json.data.token;
    expect((await report(channel, n.id, other)).status).toBe(403);
    const mine = (await call('POST', '/keys', { body: { name: 'p', scopes: ['publish'], channels: [channel] } })).json
      .data.token;
    expect((await report(channel, n.id, mine)).status).toBe(200);
    expect((await report(channel, crypto.randomUUID(), mine)).status).toBe(404);
    expect((await report('Bad Name', n.id)).status).toBe(400);
  });
});

describe('opened reports', () => {
  it('counts opens by source on public channels', async () => {
    const channel = uniq('open');
    const n = await send(channel);
    expect((await opened(channel, n.id)).json.data).toEqual({ recorded: true });
    expect((await opened(channel, n.id, { source: 'fcm' })).status).toBe(200);
    expect((await opened(channel, n.id, { source: 'webpush' })).status).toBe(200);
    expect((await opened(channel, n.id, { source: 'webpush' })).status).toBe(200);
    expect((await opened(channel, n.id, { source: 'email' })).status).toBe(400);
    expect((await opened(channel, crypto.randomUUID())).status).toBe(404);

    const r = (await report(channel, n.id)).json.data;
    expect(r.totals.opened).toBe(4);
    expect(r.transports.inbox.opened).toBe(1);
    expect(r.transports.fcm.opened).toBe(1);
    expect(r.transports.webPush.opened).toBe(2);
  });

  it('accepts reports from any origin', async () => {
    const channel = uniq('open');
    const n = await send(channel);
    const res = await call('OPTIONS', `/notifications/${channel}/${n.id}/opened`, {
      token: null,
      headers: { Origin: 'https://app.example.org', 'Access-Control-Request-Method': 'POST' },
    });
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('needs read access on private channels', async () => {
    const channel = uniq('open');
    await call('POST', '/channels', { body: { name: channel, visibility: 'private' } });
    const n = await send(channel);
    expect((await opened(channel, n.id)).status).toBe(404);
    expect((await opened(channel, n.id, undefined, 'nmk_not-a-real-key')).status).toBe(401);
    const reader = (await call('POST', '/keys', { body: { name: 'r', scopes: ['read'], channels: [channel] } })).json
      .data.token;
    expect((await opened(channel, n.id, { source: 'fcm' }, reader)).status).toBe(200);
    expect((await report(channel, n.id)).json.data.transports.fcm.opened).toBe(1);
  });
});
