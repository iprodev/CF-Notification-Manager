import { Hono } from 'hono';
import { z } from 'zod';
import { hub, type AppEnv } from '../context';
import { requireAuth, resolvePrincipal } from '../lib/auth';
import { ApiError, ok, readJson, validationError } from '../lib/http';
import { channelName } from '../lib/schemas';
import { MAX_CHANNELS_PER_SUBSCRIPTION } from '../push/service';
import { allowedPushEndpoint, validTargetKeys } from '../push/webpush';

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

/** Public: what a page needs to subscribe. */
pushRoutes.get('/push/config', async (c) => {
  const cfg = c.get('cfg');
  const h = hub(c.env);
  const [publicKey, bot] = await Promise.all([h.pushPublicKey(new URL(c.req.url).origin), h.telegramBot()]);
  const telegramEnabled = cfg.push.telegramBotToken.length > 0;
  return ok(c, {
    webPush: { publicKey },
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

  let keyId: string | null = null;
  let admin = false;
  if (c.req.header('authorization')) {
    const principal = await resolvePrincipal(c);
    if (!principal) {
      throw new ApiError(401, 'UNAUTHORIZED', 'Invalid, expired or revoked token', undefined, {
        'WWW-Authenticate': 'Bearer',
      });
    }
    if (principal.kind === 'admin') admin = true;
    else keyId = principal.keyId;
  }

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
