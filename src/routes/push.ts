import { Hono } from 'hono';
import { z } from 'zod';
import { hub, type AppEnv } from '../context';
import { requireAuth, resolvePrincipal } from '../lib/auth';
import { ApiError, ok, readJson, validationError } from '../lib/http';
import { channelName } from '../lib/schemas';
import { MAX_CHANNELS_PER_SUBSCRIPTION } from '../push/service';
import { parseServiceAccount } from '../push/fcm';
import { allowedPushEndpoint, validTargetKeys } from '../push/webpush';
import type { AppContext } from '../context';

export const pushRoutes = new Hono<AppEnv>();

const endpoint = z.string().url().max(2048);

/** Accepts the browser's PushSubscription.toJSON() as is. */
const subscribeSchema = z.strictObject({
  subscription: z.object({
    endpoint,
    keys: z.object({ p256dh: z.string().min(80).max(100), auth: z.string().min(16).max(32) }),
  }),
  channels: z.array(channelName).min(1).max(MAX_CHANNELS_PER_SUBSCRIPTION),
});

const unsubscribeSchema = z.strictObject({ endpoint });

/** FCM registration tokens: long strings of letters, digits and -_: */
const fcmToken = z.string().regex(/^[A-Za-z0-9_:-]{20,4096}$/, 'is not an FCM registration token');

const deviceSchema = z.strictObject({
  token: fcmToken,
  platform: z.enum(['android', 'ios', 'web']),
  channels: z.array(channelName).min(1).max(MAX_CHANNELS_PER_SUBSCRIPTION),
});

const unregisterSchema = z.strictObject({ token: fcmToken });

/** Who is subscribing: nobody (public channels only), an owner, or a scoped key. */
async function subscriber(c: AppContext): Promise<{ keyId: string | null; admin: boolean }> {
  if (!c.req.header('authorization')) return { keyId: null, admin: false };
  const principal = await resolvePrincipal(c);
  if (!principal) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Invalid, expired or revoked token', undefined, {
      'WWW-Authenticate': 'Bearer',
    });
  }
  return principal.kind === 'admin' ? { keyId: null, admin: true } : { keyId: principal.keyId, admin: false };
}

/** Public: what a page needs to subscribe. */
pushRoutes.get('/push/config', async (c) => {
  const cfg = c.get('cfg');
  const h = hub(c.env);
  const [publicKey, bot] = await Promise.all([h.pushPublicKey(new URL(c.req.url).origin), h.telegramBot()]);
  const telegramEnabled = cfg.push.telegramBotToken.length > 0;
  return ok(c, {
    webPush: { publicKey },
    fcm: { enabled: parseServiceAccount(cfg.push.fcmServiceAccount) !== null },
    telegram: {
      enabled: telegramEnabled,
      botUsername: telegramEnabled ? bot : null,
      link: telegramEnabled && bot ? `https://t.me/${bot}` : null,
    },
  });
});

/**
 * Subscribes a browser to channels (replacing its previous list). Public channels need no
 * token; private channels need a token with read access, checked again at every delivery.
 */
pushRoutes.post('/push/subscriptions', async (c) => {
  const parsed = subscribeSchema.safeParse(await readJson(c));
  if (!parsed.success) throw validationError(parsed.error);
  const { subscription, channels } = parsed.data;
  if (!allowedPushEndpoint(subscription.endpoint, c.get('cfg').push.extraHosts)) {
    throw new ApiError(400, 'INVALID_BODY', 'subscription.endpoint: not a known push service', [
      { path: 'subscription.endpoint', message: 'not a known push service' },
    ]);
  }
  if (!(await validTargetKeys(subscription.keys.p256dh, subscription.keys.auth))) {
    throw new ApiError(400, 'INVALID_BODY', 'subscription.keys: not a valid P-256 key and 16-byte secret', [
      { path: 'subscription.keys', message: 'not a valid P-256 key and 16-byte secret' },
    ]);
  }

  const { keyId, admin } = await subscriber(c);

  const result = await hub(c.env).subscribeWebPush(
    {
      endpoint: subscription.endpoint,
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth,
      channels,
      keyId,
      admin,
    },
    new URL(c.req.url).origin,
  );
  if (!result.ok) {
    throw new ApiError(503, 'UNAVAILABLE', 'This deployment has reached its MAX_PUSH_SUBSCRIPTIONS limit');
  }
  return ok(c, { id: result.id, channels: result.channels }, 201, { missing: result.missing });
});

/** Public: anyone holding the (secret) endpoint URL can unsubscribe it. */
pushRoutes.post('/push/unsubscribe', async (c) => {
  const parsed = unsubscribeSchema.safeParse(await readJson(c));
  if (!parsed.success) throw validationError(parsed.error);
  return ok(c, { unsubscribed: await hub(c.env).unsubscribeWebPush(parsed.data.endpoint) });
});

pushRoutes.get('/push/stats', requireAuth('admin'), async (c) => {
  return ok(c, await hub(c.env).pushStats());
});

/** Native apps (Android, iOS, Flutter) register their FCM token here; same access rules as browsers. */
pushRoutes.post('/push/devices', async (c) => {
  if (!parseServiceAccount(c.get('cfg').push.fcmServiceAccount)) {
    throw new ApiError(503, 'NOT_CONFIGURED', 'FCM is not configured: set the FCM_SERVICE_ACCOUNT secret');
  }
  const parsed = deviceSchema.safeParse(await readJson(c));
  if (!parsed.success) throw validationError(parsed.error);
  const { token, platform, channels } = parsed.data;
  const { keyId, admin } = await subscriber(c);
  const result = await hub(c.env).subscribeDevice({
    endpoint: token,
    platform,
    channels,
    keyId,
    admin,
    p256dh: '',
    auth: '',
  });
  if (!result.ok) {
    throw new ApiError(503, 'UNAVAILABLE', 'This deployment has reached its MAX_PUSH_SUBSCRIPTIONS limit');
  }
  return ok(c, { id: result.id, channels: result.channels }, 201, { missing: result.missing });
});

pushRoutes.post('/push/devices/unregister', async (c) => {
  const parsed = unregisterSchema.safeParse(await readJson(c));
  if (!parsed.success) throw validationError(parsed.error);
  return ok(c, { unregistered: await hub(c.env).unsubscribeDevice(parsed.data.token) });
});
