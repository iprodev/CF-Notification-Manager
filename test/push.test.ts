import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationHub } from '../src/hub';
import { base64UrlDecode, base64UrlEncode } from '../src/lib/crypto';
import type { PushService } from '../src/push/service';
import { webhookSecret } from '../src/push/telegram';
import { allowedPushEndpoint, encryptPayload, generateVapidKeys, vapidAuthorization } from '../src/push/webpush';
import { call, hubStub, send, uniq } from './helpers';

const BOT_TOKEN = '123456:test-bot-token';
const enc = new TextEncoder();

// ─── Helpers ──────────────────────────────────────────────────────────────────

interface Browser {
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } };
  privateKey: CryptoKey;
  publicRaw: Uint8Array;
  auth: Uint8Array;
}

async function browser(host = 'https://fcm.googleapis.com'): Promise<Browser> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ])) as CryptoKeyPair;
  const publicRaw = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    subscription: {
      endpoint: `${host}/fcm/send/${crypto.randomUUID()}`,
      keys: { p256dh: base64UrlEncode(publicRaw), auth: base64UrlEncode(auth) },
    },
    privateKey: pair.privateKey,
    publicRaw,
    auth,
  };
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

/** The receiving side of RFC 8291, as a browser does it. */
async function decrypt(body: Uint8Array, b: Browser): Promise<any> {
  const salt = body.slice(0, 16);
  const idlen = body[20]!;
  const asPublic = body.slice(21, 21 + idlen);
  const ciphertext = body.slice(21 + idlen);
  const asKey = await crypto.subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: asKey } as SubtleCryptoDeriveKeyAlgorithm,
      b.privateKey,
      256,
    ),
  );
  const info = new Uint8Array([...enc.encode('WebPush: info\0'), ...b.publicRaw, ...asPublic]);
  const ikm = await hkdf(b.auth, ecdh, info, 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ciphertext));
  expect(plain[plain.length - 1]).toBe(2);
  return JSON.parse(new TextDecoder().decode(plain.slice(0, -1)));
}

interface Sent {
  url: string;
  headers: Headers;
  body: Uint8Array;
  json?: any;
}

/** Replaces outgoing HTTP of the Durable Object and the Worker. */
function mockOutbound(handler: (req: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const body = new Uint8Array(await req.arrayBuffer());
    const entry: Sent = { url: req.url, headers: req.headers, body };
    if (req.headers.get('content-type')?.includes('json')) entry.json = JSON.parse(new TextDecoder().decode(body));
    sent.push(entry);
    return handler(entry);
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(impl as typeof fetch);
  return { sent, impl };
}

async function withPush<T>(fn: (push: PushService) => Promise<T> | T): Promise<T> {
  return runInDurableObject(hubStub(), async (instance: NotificationHub) =>
    fn((instance as unknown as { push: PushService }).push),
  );
}

/**
 * Mocks outgoing HTTP for the Worker and the Durable Object. Install it before publishing:
 * the hub's alarm also delivers on its own, as it does in production.
 */
async function outbound(handler: (req: Sent) => Response | Promise<Response>) {
  const mock = mockOutbound(handler);
  await withPush((push) => {
    push.fetch = mock.impl as typeof fetch;
  });
  return mock;
}

/** Runs deliveries (as the alarm does) until nothing is due at `now`. */
async function deliver(now = Date.now()) {
  for (let i = 0; i < 20; i++) {
    const r = await withPush((push) => push.deliver(now));
    const due = await withPush((push) => push.nextDueAt(now));
    if (r.attempted === 0 && (due === null || due > now)) break;
  }
}

async function subscribe(b: Browser, channels: string[], token: string | null = null) {
  return call('POST', '/push/subscriptions', { token, body: { subscription: b.subscription, channels } });
}

const telegramOk = (result: unknown = true) => Response.json({ ok: true, result });

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── Crypto ───────────────────────────────────────────────────────────────────

describe('Web Push crypto', () => {
  it('matches the RFC 8291 test vector', async () => {
    const asPublic = base64UrlDecode(
      'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
    );
    const body = await encryptPayload(
      {
        p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
      enc.encode('When I grow up, I want to be a watermelon'),
      {
        senderPrivateJwk: {
          kty: 'EC',
          crv: 'P-256',
          d: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
          x: base64UrlEncode(asPublic.slice(1, 33)),
          y: base64UrlEncode(asPublic.slice(33)),
        },
        senderPublic: asPublic,
        salt: base64UrlDecode('DGv6ra1nlYgDCS1FRnbzlw'),
      },
    );
    expect(base64UrlEncode(body)).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    );
  });

  it('signs VAPID tokens that verify with the public key', async () => {
    const keys = await generateVapidKeys();
    const header = await vapidAuthorization(keys, 'https://fcm.googleapis.com', 'mailto:me@example.com');
    const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header)!;
    expect(k).toBe(keys.publicKey);
    const [h, p, s] = jwt!.split('.');
    const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(p!)));
    expect(claims).toMatchObject({ aud: 'https://fcm.googleapis.com', sub: 'mailto:me@example.com' });
    expect(claims.exp - Date.now() / 1000).toBeLessThanOrEqual(12 * 3600 + 1);
    const pub = await crypto.subtle.importKey(
      'raw',
      base64UrlDecode(k!),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const valid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pub,
      base64UrlDecode(s!),
      enc.encode(`${h}.${p}`),
    );
    expect(valid).toBe(true);
  });

  it('accepts only known push services over https', () => {
    expect(allowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc')).toBe(true);
    expect(allowedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc')).toBe(true);
    expect(allowedPushEndpoint('https://web.push.apple.com/QAbc')).toBe(true);
    expect(allowedPushEndpoint('https://wns2-db5p.notify.windows.com/w/?token=abc')).toBe(true);
    expect(allowedPushEndpoint('http://fcm.googleapis.com/fcm/send/abc')).toBe(false);
    expect(allowedPushEndpoint('https://fcm.googleapis.com.evil.com/x')).toBe(false);
    expect(allowedPushEndpoint('https://internal.example/x')).toBe(false);
    expect(allowedPushEndpoint('https://internal.example/x', ['internal.example'])).toBe(true);
    expect(allowedPushEndpoint('https://user:pw@fcm.googleapis.com/x')).toBe(false);
  });
});

// ─── Web Push ─────────────────────────────────────────────────────────────────

describe('Web Push subscriptions', () => {
  it('serves a stable VAPID public key to any origin', async () => {
    const a = await call('GET', '/push/config', { token: null, headers: { Origin: 'https://shop.example' } });
    expect(a.status).toBe(200);
    expect(a.headers.get('access-control-allow-origin')).toBe('*');
    expect(base64UrlDecode(a.json.data.webPush.publicKey)).toHaveLength(65);
    const b = await call('GET', '/push/config', { token: null });
    expect(b.json.data.webPush.publicKey).toBe(a.json.data.webPush.publicKey);
    expect(a.json.data.telegram.enabled).toBe(true);
  });

  it('validates the endpoint, the keys and the channels', async () => {
    const b = await browser();
    const bad = [
      { subscription: { ...b.subscription, endpoint: 'https://evil.example/push' }, channels: ['a'] },
      {
        subscription: { ...b.subscription, keys: { p256dh: 'A'.repeat(87), auth: b.subscription.keys.auth } },
        channels: ['a'],
      },
      { subscription: b.subscription, channels: [] },
      { subscription: b.subscription, channels: ['NOPE'] },
      { subscription: b.subscription, channels: ['a'], extra: 1 },
    ];
    for (const body of bad) {
      const res = await call('POST', '/push/subscriptions', { token: null, body });
      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
  });

  it('allows cross-origin subscribing and replaces the channel list', async () => {
    const preflight = await call('OPTIONS', '/push/subscriptions', {
      token: null,
      headers: { Origin: 'https://shop.example', 'Access-Control-Request-Method': 'POST' },
    });
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*');

    const b = await browser();
    const first = await call('POST', '/push/subscriptions', {
      token: null,
      headers: { Origin: 'https://shop.example' },
      body: { subscription: b.subscription, channels: ['news-a', 'news-b'] },
    });
    expect(first.status).toBe(201);
    expect(first.headers.get('access-control-allow-origin')).toBe('*');
    expect(first.json.data.channels).toEqual(['news-a', 'news-b']);
    const second = await subscribe(b, ['news-c']);
    expect(second.json.data.id).toBe(first.json.data.id);
    expect(second.json.data.channels).toEqual(['news-c']);

    expect(
      (await call('POST', '/push/unsubscribe', { token: null, body: { endpoint: b.subscription.endpoint } })).json.data,
    ).toEqual({ unsubscribed: true });
    expect(
      (await call('POST', '/push/unsubscribe', { token: null, body: { endpoint: b.subscription.endpoint } })).json.data,
    ).toEqual({ unsubscribed: false });
  });

  it('reports private channels the token cannot read as missing', async () => {
    const ch = uniq('pp');
    await call('POST', '/channels', { body: { name: ch, visibility: 'private' } });
    const anon = await subscribe(await browser(), [ch, 'some-public']);
    expect(anon.json.meta.missing).toContain(ch);

    const key = (await call('POST', '/keys', { body: { name: 'push', scopes: ['read'], channels: [ch] } })).json.data;
    const keyed = await subscribe(await browser(), [ch], key.token);
    expect(keyed.json.meta.missing).toEqual([]);
    expect((await subscribe(await browser(), [ch], 'nmk_wrong')).status).toBe(401);
  });

  it('only the owner sees statistics', async () => {
    expect((await call('GET', '/push/stats', { token: null })).status).toBe(401);
    const stats = await call('GET', '/push/stats');
    expect(stats.status).toBe(200);
    expect(stats.json.data.webPush.subscriptions).toBeGreaterThan(0);
  });
});

describe('Web Push delivery', () => {
  it('encrypts each notification for each subscriber', async () => {
    const ch = uniq('wp');
    const b1 = await browser();
    const b2 = await browser('https://updates.push.services.mozilla.com');
    await subscribe(b1, [ch]);
    await subscribe(b2, [ch, uniq('other')]);
    const { publicKey } = (await call('GET', '/push/config', { token: null })).json.data.webPush;

    const { sent } = await outbound(() => new Response(null, { status: 201 }));
    const n = await send(ch, {
      title: 'Hello push',
      body: '<b>Bold</b> text',
      url: 'https://example.com/x',
      type: 'warning',
    });
    await deliver();

    expect(sent.map((s) => s.url).sort()).toEqual([b1.subscription.endpoint, b2.subscription.endpoint].sort());
    for (const s of sent) {
      expect(s.headers.get('content-encoding')).toBe('aes128gcm');
      expect(s.headers.get('urgency')).toBe('high');
      expect(Number(s.headers.get('ttl'))).toBeGreaterThan(600_000 - 60);
      expect(s.headers.get('authorization')).toMatch(
        new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${publicKey}$`),
      );
      const b = s.url === b1.subscription.endpoint ? b1 : b2;
      expect(await decrypt(s.body, b)).toMatchObject({
        id: n.id,
        channel: ch,
        title: 'Hello push',
        body: 'Bold text',
        type: 'warning',
        url: 'https://example.com/x',
      });
    }
  });

  it('works through large channels in batches of at most 40', async () => {
    const ch = uniq('big');
    for (let i = 0; i < 45; i++) await subscribe(await browser(), [ch]);
    const { sent } = await outbound(() => new Response(null, { status: 201 }));
    const runs: number[] = [];
    await withPush((push) => {
      const original = push.deliver.bind(push);
      push.deliver = async (now?: number) => {
        const r = await original(now);
        if (r.attempted > 0) runs.push(r.attempted);
        return r;
      };
    });
    try {
      await send(ch);
      await deliver();
    } finally {
      await withPush((push) => {
        delete (push as unknown as Record<string, unknown>).deliver; // back to the prototype method
      });
    }
    expect(sent).toHaveLength(45);
    expect(new Set(sent.map((s) => s.url)).size).toBe(45);
    expect(Math.max(...runs)).toBeLessThanOrEqual(40);
    expect(runs.length).toBeGreaterThanOrEqual(2);
  });

  it('drops expired subscriptions and retries when the service is busy', async () => {
    const ch = uniq('retry');
    const gone = await browser();
    const busy = await browser();
    await subscribe(gone, [ch]);
    await subscribe(busy, [ch]);
    let busyCalls = 0;
    await outbound((req) => {
      if (req.url === gone.subscription.endpoint) return new Response(null, { status: 410 });
      busyCalls++;
      return busyCalls === 1
        ? new Response(null, { status: 429, headers: { 'Retry-After': '120' } })
        : new Response(null, { status: 201 });
    });
    await send(ch);
    const now = Date.now();
    await deliver(now);
    const stats = (await call('GET', '/push/stats')).json.data;
    expect(stats.webPush.byChannel.find((c: { channel: string }) => c.channel === ch).subscribers).toBe(1);
    expect(stats.pending.retries).toBeGreaterThanOrEqual(1);
    expect(busyCalls).toBe(1);

    await deliver(now + 60_000); // not due yet (Retry-After: 120)
    expect(busyCalls).toBe(1);
    await deliver(now + 125_000);
    expect(busyCalls).toBe(2);
  });

  it('respects private channels at delivery time', async () => {
    const ch = uniq('privpush');
    await call('POST', '/channels', { body: { name: ch, visibility: 'private' } });
    const key = (await call('POST', '/keys', { body: { name: 'r', scopes: ['read'], channels: [ch] } })).json.data;
    const anon = await browser();
    const keyed = await browser();
    await subscribe(anon, [ch]);
    await subscribe(keyed, [ch], key.token);

    const { sent } = await outbound(() => new Response(null, { status: 201 }));
    await send(ch);
    await deliver();
    expect(sent.map((s) => s.url)).toEqual([keyed.subscription.endpoint]);

    await call('DELETE', `/keys/${key.key.id}`);
    await send(ch);
    await deliver();
    expect(sent).toHaveLength(1); // the revoked key's subscription gets nothing more
  });

  it('forgets subscriptions of a deleted channel', async () => {
    const ch = uniq('del');
    await subscribe(await browser(), [ch]);
    await outbound(() => new Response(null, { status: 201 }));
    await send(ch);
    await call('DELETE', `/channels/${ch}`);
    const stats = (await call('GET', '/push/stats')).json.data;
    expect(stats.webPush.byChannel.some((c: { channel: string }) => c.channel === ch)).toBe(false);
  });
});

// ─── Telegram ─────────────────────────────────────────────────────────────────

describe('Telegram', () => {
  let secret: string;
  beforeEach(async () => {
    secret = await webhookSecret(BOT_TOKEN);
  });

  function update(
    text: string,
    chat: Record<string, unknown> = { id: 777, type: 'private', first_name: 'Hemn' },
    from = 42,
  ) {
    return call('POST', '/telegram/webhook', {
      token: null,
      headers: { 'X-Telegram-Bot-Api-Secret-Token': secret },
      body: { update_id: 1, message: { message_id: 1, text, chat, from: { id: from } } },
    });
  }

  it('sets up the webhook with a secret derived from the token', async () => {
    const { sent } = mockOutbound((req) =>
      req.url.endsWith('/getMe') ? telegramOk({ id: 1, username: 'NotifyTestBot' }) : telegramOk(),
    );
    const res = await call('POST', '/telegram/setup');
    expect(res.status).toBe(200);
    expect(res.json.data).toMatchObject({ botUsername: 'NotifyTestBot', link: 'https://t.me/NotifyTestBot' });
    const hook = sent.find((s) => s.url.endsWith('/setWebhook'))!;
    expect(hook.url).toBe(`https://api.telegram.org/bot${BOT_TOKEN}/setWebhook`);
    expect(hook.json).toMatchObject({ url: 'https://test.local/telegram/webhook', secret_token: secret });
    expect(sent.some((s) => s.url.endsWith('/setMyCommands'))).toBe(true);
    expect((await call('GET', '/push/config', { token: null })).json.data.telegram.link).toBe(
      'https://t.me/NotifyTestBot',
    );
  });

  it('rejects webhook calls without the secret', async () => {
    const res = await call('POST', '/telegram/webhook', { token: null, body: { update_id: 1 } });
    expect(res.status).toBe(401);
  });

  it('lets chats subscribe to public channels through bot commands', async () => {
    const ch = uniq('tg');
    await send(ch);
    const sub = await update(`/start ${ch}`);
    expect(sub.json).toMatchObject({ method: 'sendMessage', chat_id: 777, parse_mode: 'HTML' });
    expect(sub.json.text).toContain('Subscribed');
    expect((await update(`/subscribe@NotifyTestBot ${ch}`)).json.text).toContain('already');
    expect((await update('/list')).json.text).toContain(ch);
    expect((await update('/id')).json.text).toContain('777');

    const priv = uniq('tgpriv');
    await call('POST', '/channels', { body: { name: priv, visibility: 'private' } });
    expect((await update(`/subscribe ${priv}`)).json.text).toContain('not found');
    expect((await update(`/subscribe ${uniq('nothing')}`)).json.text).toContain('not found');
    expect((await update('/subscribe@OtherBot x')).json).toEqual({});

    expect((await update(`/unsubscribe ${ch}`)).json.text).toBe('Unsubscribed.');
    expect((await update('/stop')).json.text).toContain('no subscriptions');
  });

  it('only lets group administrators change subscriptions', async () => {
    const ch = uniq('tggroup');
    await send(ch);
    const group = { id: -100555, type: 'supergroup', title: 'Ops' };
    mockOutbound((req) => telegramOk({ status: req.json.user_id === 1 ? 'administrator' : 'member' }));
    expect((await update(`/subscribe ${ch}`, group, 2)).json.text).toContain('Only group administrators');
    expect((await update(`/subscribe ${ch}`, group, 1)).json.text).toContain('Subscribed');
    expect((await update('/list', group, 2)).json.text).toContain(ch); // reading is fine
  });

  it('links chats, delivers formatted messages and handles Telegram errors', async () => {
    const ch = uniq('tglink');
    const { sent } = await outbound((req) => {
      if (req.url.endsWith('/getChat')) return telegramOk({ id: -100777, type: 'channel', title: 'Alerts' });
      const chat = String(req.json.chat_id);
      if (chat === '-100999')
        return Response.json({ ok: false, error_code: 403, description: 'Forbidden: bot was kicked' });
      if (chat === '-100888') {
        return Response.json({
          ok: false,
          error_code: 400,
          description: 'Bad Request: group chat was upgraded to a supergroup chat',
          parameters: { migrate_to_chat_id: -100889 },
        });
      }
      return telegramOk({ message_id: 1 });
    });

    const link = await call('POST', '/telegram/subscriptions', { body: { channel: ch, chatId: '@alerts_channel' } });
    expect(link.status).toBe(201);
    expect(link.json.data).toMatchObject({ channel: ch, chatId: '-100777', title: 'Alerts', created: true });

    await withPush(async (push) => {
      push.addTelegram(ch, '-100999', 'bot', 'Kicked', Date.now());
      push.addTelegram(ch, '-100888', 'admin', 'Old group', Date.now());
    });
    await send(ch, {
      title: 'Disk <full>',
      body: 'Server 1 is at 95%',
      format: 'text',
      type: 'error',
      url: 'https://example.com/s1',
    });
    await deliver();

    const message = sent.find((s) => s.url.endsWith('/sendMessage') && s.json.chat_id === '-100777')!;
    expect(message.json.parse_mode).toBe('HTML');
    expect(message.json.text).toBe(
      `❌ <b>Disk &lt;full&gt;</b>\nServer 1 is at 95%\n\n<a href="https://example.com/s1">https://example.com/s1</a>\n<i>${ch}</i>`,
    );

    const subs = (await call('GET', '/telegram')).json.data.subscriptions.filter(
      (s: { channel: string }) => s.channel === ch,
    );
    expect(subs.map((s: { chatId: string }) => s.chatId).sort()).toEqual(['-100777', '-100889']); // kicked bot chat removed, group migrated
    await deliver(); // the migrated chat gets the message again under its new id
    expect(sent.some((s) => s.url.endsWith('/sendMessage') && s.json.chat_id === '-100889')).toBe(true);

    expect((await call('DELETE', `/telegram/subscriptions/${ch}/-100777`)).status).toBe(200);
    expect((await call('DELETE', `/telegram/subscriptions/${ch}/-100777`)).status).toBe(404);
  });

  it('needs manage access to link a channel', async () => {
    const key = (await call('POST', '/keys', { body: { name: 'pub', scopes: ['publish'], channels: ['*'] } })).json
      .data;
    const res = await call('POST', '/telegram/subscriptions', {
      token: key.token,
      body: { channel: 'x', chatId: '1' },
    });
    expect(res.status).toBe(403);
  });
});
