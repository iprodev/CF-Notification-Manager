import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { base64UrlDecode, base64UrlEncode } from '../src/lib/crypto';
import { call, send, uniq } from './helpers';
import { deliver, outbound, withPush, type Sent } from './push-helpers';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_URL = 'https://fcm.googleapis.com/v1/projects/test-project/messages:send';
const fcmToken = () => `dev${crypto.randomUUID().replace(/-/g, '')}:APA91b${'x'.repeat(120)}`;

afterEach(() => {
  vi.restoreAllMocks();
});

async function register(token: string, channels: string[], platform = 'android', auth: string | null = null) {
  return call('POST', '/push/devices', { token: auth, body: { token, platform, channels } });
}

/** Google's token endpoint and FCM, as the tests need them. */
function google(onSend: (req: Sent) => Response = () => Response.json({ name: 'projects/test-project/messages/1' })) {
  let tokens = 0;
  return {
    get tokens() {
      return tokens;
    },
    handler: (req: Sent) => {
      if (req.url === TOKEN_URL) {
        tokens++;
        return Response.json({ access_token: `ya29.token-${tokens}`, expires_in: 3599, token_type: 'Bearer' });
      }
      if (req.url === SEND_URL) return onSend(req);
      return new Response('unexpected', { status: 500 });
    },
  };
}

async function clearAccessToken() {
  await withPush((push) => {
    const p = push as unknown as { fcmToken: unknown; meta: { set(k: string, v: string): void } };
    p.fcmToken = null;
    p.meta.set('fcm_token', '');
  });
}

describe('FCM devices', () => {
  it('reports FCM as enabled', async () => {
    expect((await call('GET', '/push/config', { token: null })).json.data.fcm).toEqual({ enabled: true });
  });

  it('validates and replaces registrations', async () => {
    for (const body of [
      { token: 'short', platform: 'android', channels: ['a'] },
      { token: fcmToken(), platform: 'windows', channels: ['a'] },
      { token: fcmToken(), platform: 'ios', channels: [] },
      { token: 'bad token with spaces and more than twenty characters', platform: 'ios', channels: ['a'] },
    ]) {
      expect((await call('POST', '/push/devices', { token: null, body })).status, JSON.stringify(body)).toBe(400);
    }
    const token = fcmToken();
    const first = await register(token, ['app-a', 'app-b']);
    expect(first.status).toBe(201);
    const second = await register(token, ['app-c'], 'ios');
    expect(second.json.data).toEqual({ id: first.json.data.id, channels: ['app-c'] });
    const stats = (await call('GET', '/push/stats')).json.data;
    expect(stats.fcm.enabled).toBe(true);
    expect(stats.fcm.byPlatform.ios).toBeGreaterThanOrEqual(1);

    const off = { token: null, body: { token } };
    expect((await call('POST', '/push/devices/unregister', off)).json.data).toEqual({ unregistered: true });
    expect((await call('POST', '/push/devices/unregister', off)).json.data).toEqual({ unregistered: false });
  });

  it('signs in with the service account and sends one message per device', async () => {
    await clearAccessToken();
    const ch = uniq('fcm');
    const android = fcmToken();
    const ios = fcmToken();
    await register(android, [ch], 'android');
    await register(ios, [ch], 'ios');
    const g = google();
    const { sent } = await outbound(g.handler);

    const n = await send(ch, {
      title: 'Order shipped',
      body: 'Your <b>order</b> is on its way',
      type: 'error',
      url: 'https://example.com/o/1',
    });
    await deliver();

    // The OAuth assertion is an RS256 JWT for the service account.
    const tokenReq = sent.find((s) => s.url === TOKEN_URL)!;
    const form = new URLSearchParams(new TextDecoder().decode(tokenReq.body));
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [h, p, sig] = form.get('assertion')!.split('.');
    const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(p!)));
    expect(claims).toMatchObject({
      iss: 'push@test-project.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: TOKEN_URL,
    });
    expect(claims.exp - claims.iat).toBe(3600);
    const pem = (env as unknown as { FCM_TEST_PUBLIC_KEY: string }).FCM_TEST_PUBLIC_KEY;
    const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, '')), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey('spki', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, [
      'verify',
    ]);
    expect(
      await crypto.subtle.verify(
        'RSASSA-PKCS1-v1_5',
        key,
        base64UrlDecode(sig!),
        new TextEncoder().encode(`${h}.${p}`),
      ),
    ).toBe(true);

    const messages = sent.filter((s) => s.url === SEND_URL);
    expect(messages).toHaveLength(2);
    expect(messages.every((m) => m.headers.get('authorization') === 'Bearer ya29.token-1')).toBe(true);
    const msg = messages.find((m) => m.json.message.token === android)!.json.message;
    expect(msg.notification).toEqual({ title: 'Order shipped', body: 'Your order is on its way' });
    expect(msg.data).toEqual({
      id: n.id,
      channel: ch,
      type: 'error',
      url: 'https://example.com/o/1',
      createdAt: String(n.createdAt),
    });
    expect(msg.android).toMatchObject({ priority: 'HIGH', notification: { tag: n.id } });
    expect(msg.android.ttl).toMatch(/^\d+s$/);
    expect(msg.apns.headers['apns-priority']).toBe('10');
    expect(msg.apns.payload.aps['thread-id']).toBe(ch);
    expect(messages.find((m) => m.json.message.token === ios)).toBeDefined();

    // The access token is reused.
    await send(ch);
    await deliver();
    expect(g.tokens).toBe(1);
    expect(sent.filter((s) => s.url === SEND_URL)).toHaveLength(4);
  });

  it('removes unregistered devices, refreshes rejected tokens and retries busy errors', async () => {
    await clearAccessToken();
    const ch = uniq('fcmerr');
    const gone = fcmToken();
    const busy = fcmToken();
    await register(gone, [ch]);
    await register(busy, [ch]);
    let busyCalls = 0;
    const g = google((req) => {
      if (req.json.message.token === gone) {
        return Response.json(
          {
            error: {
              code: 404,
              status: 'NOT_FOUND',
              message: 'Requested entity was not found.',
              details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }],
            },
          },
          { status: 404 },
        );
      }
      busyCalls++;
      if (busyCalls === 1) return Response.json({ error: { code: 401, status: 'UNAUTHENTICATED' } }, { status: 401 });
      if (busyCalls === 2) {
        return Response.json(
          { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } },
          { status: 429, headers: { 'Retry-After': '60' } },
        );
      }
      return Response.json({ name: 'ok' });
    });
    await outbound(g.handler);
    await send(ch);
    const now = Date.now();
    await deliver(now);
    await deliver(now + 2_000); // after the 401: a new access token, then 429
    expect(g.tokens).toBe(2);
    expect(busyCalls).toBe(2);
    await deliver(now + 120_000); // Retry-After passed
    expect(busyCalls).toBe(3);
    const stats = (await call('GET', '/push/stats')).json.data;
    expect(stats.webPush.byChannel.find((c: { channel: string }) => c.channel === ch).subscribers).toBe(1);
  });

  it('sends private channels only to devices with read access', async () => {
    const ch = uniq('fcmpriv');
    await call('POST', '/channels', { body: { name: ch, visibility: 'private' } });
    const key = (await call('POST', '/keys', { body: { name: 'app', scopes: ['read'], channels: [ch] } })).json.data;
    const anon = fcmToken();
    const keyed = fcmToken();
    expect((await register(anon, [ch])).json.meta.missing).toEqual([ch]);
    expect((await register(keyed, [ch], 'android', key.token)).json.meta.missing).toEqual([]);
    const { sent } = await outbound(google().handler);
    await send(ch);
    await deliver();
    expect(sent.filter((s) => s.url === SEND_URL).map((s) => s.json.message.token)).toEqual([keyed]);
  });
});

describe('FCM message', () => {
  it('encodes base64url helpers consistently', () => {
    expect(base64UrlEncode(base64UrlDecode('AQID_-8'))).toBe('AQID_-8');
  });
});
