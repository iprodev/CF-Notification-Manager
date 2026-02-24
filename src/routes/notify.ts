import { Hono } from 'hono';
import type { Env, Notification } from '../types';
import { notifySchema, broadcastSchema } from '../lib/schema';
import { success, error } from '../lib/response';
import { isAuthorized } from '../lib/auth';
import {
  saveNotification,
  upsertChannel,
  incrementChannelCounter,
  enforceChannelLimit,
  listChannels,
} from '../lib/kv';

export const notifyRouter = new Hono<{ Bindings: Env }>();

notifyRouter.post('/notify', async (c) => {
  if (!isAuthorized(c)) return error(c, 401, 'UNAUTHORIZED', 'Authentication required');
  try {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return error(c, 400, 'INVALID_BODY', 'Request body must be valid JSON');
    }

    const parsed = notifySchema.safeParse(body);
    if (!parsed.success) {
      const isChannelError = parsed.error.errors.some((e) => e.path[0] === 'channel');
      if (isChannelError) {
        return error(c, 400, 'INVALID_CHANNEL', 'Invalid channel name: must be lowercase alphanumeric with hyphens');
      }
      return error(c, 400, 'INVALID_BODY', parsed.error.errors[0]?.message ?? 'Invalid request body');
    }

    const data = parsed.data;
    const defaultTtl = parseInt(c.env.DEFAULT_TTL_SECONDS, 10);
    const maxTtl = parseInt(c.env.MAX_TTL_SECONDS, 10);
    const maxPerChannel = parseInt(c.env.MAX_NOTIFICATIONS_PER_CHANNEL, 10);
    const ttlSeconds = Math.min(data.ttl ?? defaultTtl, maxTtl);

    const now = Date.now();
    const notif: Notification = {
      id: crypto.randomUUID(),
      channel: data.channel,
      title: data.title,
      body: data.body,
      type: data.type,
      createdAt: now,
      expiresAt: now + ttlSeconds * 1000,
    };
    if (data.data !== undefined) notif.data = data.data;

    await upsertChannel(c.env.NOTIFICATIONS_KV, data.channel);
    await saveNotification(c.env.NOTIFICATIONS_KV, notif, ttlSeconds);
    await incrementChannelCounter(c.env.NOTIFICATIONS_KV, data.channel);
    await enforceChannelLimit(c.env.NOTIFICATIONS_KV, data.channel, maxPerChannel);

    return success(c, notif, 201);
  } catch (err) {
    console.error(err);
    return error(c, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
});

notifyRouter.post('/broadcast', async (c) => {
  if (!isAuthorized(c)) return error(c, 401, 'UNAUTHORIZED', 'Authentication required');
  try {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return error(c, 400, 'INVALID_BODY', 'Request body must be valid JSON');
    }

    const parsed = broadcastSchema.safeParse(body);
    if (!parsed.success) {
      const isChannelError = parsed.error.errors.some((e) => e.path[0] === 'channels');
      if (isChannelError) {
        return error(c, 400, 'INVALID_CHANNEL', 'Invalid channel name: must be lowercase alphanumeric with hyphens');
      }
      return error(c, 400, 'INVALID_BODY', parsed.error.errors[0]?.message ?? 'Invalid request body');
    }

    const data = parsed.data;
    const defaultTtl = parseInt(c.env.DEFAULT_TTL_SECONDS, 10);
    const maxTtl = parseInt(c.env.MAX_TTL_SECONDS, 10);
    const maxPerChannel = parseInt(c.env.MAX_NOTIFICATIONS_PER_CHANNEL, 10);
    const ttlSeconds = Math.min(data.ttl ?? defaultTtl, maxTtl);

    // Determine target channels
    let targetChannels: string[];
    if (!data.channels || data.channels.length === 0) {
      const allChannels = await listChannels(c.env.NOTIFICATIONS_KV);
      targetChannels = allChannels.map((ch) => ch.name);
    } else {
      targetChannels = data.channels;
    }

    if (targetChannels.length === 0) {
      return success(c, { sent: 0, channels: [] as string[] });
    }

    await Promise.all(
      targetChannels.map(async (channel) => {
        const now = Date.now();
        const notif: Notification = {
          id: crypto.randomUUID(),
          channel,
          title: data.title,
          body: data.body,
          type: data.type,
          createdAt: now,
          expiresAt: now + ttlSeconds * 1000,
        };
        if (data.data !== undefined) notif.data = data.data;

        await upsertChannel(c.env.NOTIFICATIONS_KV, channel);
        await saveNotification(c.env.NOTIFICATIONS_KV, notif, ttlSeconds);
        await incrementChannelCounter(c.env.NOTIFICATIONS_KV, channel);
        await enforceChannelLimit(c.env.NOTIFICATIONS_KV, channel, maxPerChannel);
      }),
    );

    return success(c, { sent: targetChannels.length, channels: targetChannels });
  } catch (err) {
    console.error(err);
    return error(c, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
});
