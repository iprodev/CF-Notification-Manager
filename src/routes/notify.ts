import { Hono } from 'hono';
import { hub, type AppContext, type AppEnv } from '../context';
import { assertScope, requireAuth } from '../lib/auth';
import { canonicalJson, sha256Hex } from '../lib/crypto';
import { ApiError, ok, readJson, validationError } from '../lib/http';
import { prepareBody } from '../lib/sanitize';
import { broadcastSchema, idempotencyKeySchema, notifySchema } from '../lib/schemas';
import { channelMatches, type JsonObject, type NotificationContent, type PublishRequest } from '../types';

export const notifyRoutes = new Hono<AppEnv>();

interface ContentInput {
  title: string;
  body: string;
  format: 'html' | 'text';
  type: NotificationContent['type'];
  url?: string;
  data?: Record<string, unknown>;
  ttl?: number;
}

export async function buildContent(input: ContentInput): Promise<NotificationContent> {
  const { body, bodyText } = await prepareBody(input.body, input.format);
  if (!bodyText && !/<img\b/i.test(body)) {
    throw new ApiError(400, 'INVALID_BODY', 'body: has no visible content after removing unsafe HTML', [
      { path: 'body', message: 'has no visible content after removing unsafe HTML' },
    ]);
  }
  const content: NotificationContent = { title: input.title, body, bodyText, type: input.type };
  if (input.url !== undefined) content.url = input.url;
  if (input.data !== undefined) content.data = input.data as JsonObject;
  return content;
}

async function idempotency(c: AppContext, route: string, payload: unknown): Promise<PublishRequest['idempotency']> {
  const raw = c.req.header('idempotency-key');
  if (raw === undefined) return undefined;
  const parsed = idempotencyKeySchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError(400, 'INVALID_BODY', `Idempotency-Key header: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  }
  return {
    key: `${route}:${parsed.data}`,
    fingerprint: await sha256Hex(canonicalJson(payload)),
  };
}

async function publish(c: AppContext, route: string, channels: string[], input: ContentInput, payload: unknown) {
  const cfg = c.get('cfg');
  const request: PublishRequest = {
    channels,
    content: await buildContent(input),
    ttlSeconds: Math.min(input.ttl ?? cfg.defaultTtlSeconds, cfg.maxTtlSeconds),
    maxPerChannel: cfg.maxPerChannel,
    idempotency: await idempotency(c, route, payload),
  };
  const result = await hub(c.env).publish(request);
  if (!result.ok) {
    throw new ApiError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'This Idempotency-Key was already used with a different request body (keys are kept for 24 hours)',
    );
  }
  if (result.replayed) c.header('Idempotency-Replayed', 'true');
  return result;
}

notifyRoutes.post('/notify', requireAuth('publish'), async (c) => {
  const json = await readJson(c);
  const parsed = notifySchema.safeParse(json);
  if (!parsed.success) throw validationError(parsed.error);
  const { channel, ...input } = parsed.data;
  assertScope(c.get('principal'), 'publish', channel);

  const result = await publish(c, 'notify', [channel], input, json);
  return ok(c, result.notifications[0], result.replayed ? 200 : 201);
});

notifyRoutes.post('/broadcast', requireAuth('publish'), async (c) => {
  const json = await readJson(c);
  const parsed = broadcastSchema.safeParse(json);
  if (!parsed.success) throw validationError(parsed.error);
  const { channels, all, ...input } = parsed.data;
  const principal = c.get('principal');

  let targets: string[];
  if (all) {
    // "all" means every existing channel this caller may publish to.
    targets = (await hub(c.env).listChannels()).map((ch) => ch.name);
    if (principal.kind === 'key') targets = targets.filter((name) => channelMatches(name, principal.channels));
    if (targets.length === 0) return ok(c, { sent: 0, channels: [], notifications: [] });
  } else {
    targets = [...new Set(channels ?? [])];
    for (const name of targets) assertScope(principal, 'publish', name);
  }

  const result = await publish(c, 'broadcast', targets, input, json);
  return ok(c, {
    sent: result.notifications.length,
    channels: result.notifications.map((n) => n.channel),
    notifications: result.notifications.map((n) => ({ channel: n.channel, id: n.id })),
  });
});
