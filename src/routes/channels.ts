import { Hono } from 'hono';
import type { Env } from '../types';
import { channelParamSchema, createChannelSchema } from '../lib/schema';
import { success, error } from '../lib/response';
import { getChannel, listChannels, deleteChannel, getChannelStats, upsertChannel } from '../lib/kv';
import { isAuthorized } from '../lib/auth';

export const channelsRouter = new Hono<{ Bindings: Env }>();

// GET /channels — protected
channelsRouter.get('/channels', async (c) => {
  if (!isAuthorized(c)) return error(c, 401, 'UNAUTHORIZED', 'Authentication required');
  try {
    const channels = await listChannels(c.env.NOTIFICATIONS_KV);

    const channelsWithStats = await Promise.all(
      channels.map(async (ch) => {
        const stats = await getChannelStats(c.env.NOTIFICATIONS_KV, ch.name);
        return { ...ch, stats };
      }),
    );

    return success(c, channelsWithStats);
  } catch (err) {
    console.error(err);
    return error(c, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
});

// GET /channels/:channel/stats — protected
channelsRouter.get('/channels/:channel/stats', async (c) => {
  if (!isAuthorized(c)) return error(c, 401, 'UNAUTHORIZED', 'Authentication required');
  try {
    const channelResult = channelParamSchema.safeParse(c.req.param('channel'));
    if (!channelResult.success) {
      return error(c, 400, 'INVALID_CHANNEL', 'Invalid channel name');
    }
    const channel = channelResult.data;

    const ch = await getChannel(c.env.NOTIFICATIONS_KV, channel);
    if (!ch) return error(c, 404, 'NOT_FOUND', `Channel '${channel}' not found`);

    const stats = await getChannelStats(c.env.NOTIFICATIONS_KV, channel);
    return success(c, { channel, ...stats });
  } catch (err) {
    console.error(err);
    return error(c, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
});

// DELETE /channels/:channel — protected
channelsRouter.delete('/channels/:channel', async (c) => {
  if (!isAuthorized(c)) return error(c, 401, 'UNAUTHORIZED', 'Authentication required');
  try {
    const channelResult = channelParamSchema.safeParse(c.req.param('channel'));
    if (!channelResult.success) {
      return error(c, 400, 'INVALID_CHANNEL', 'Invalid channel name');
    }
    const channel = channelResult.data;

    const ch = await getChannel(c.env.NOTIFICATIONS_KV, channel);
    if (!ch) return error(c, 404, 'NOT_FOUND', `Channel '${channel}' not found`);

    const notificationsRemoved = await deleteChannel(c.env.NOTIFICATIONS_KV, channel);
    return success(c, { deleted: true, notificationsRemoved });
  } catch (err) {
    console.error(err);
    return error(c, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
});

// POST /channels — protected; explicitly create a channel
channelsRouter.post('/channels', async (c) => {
  if (!isAuthorized(c)) return error(c, 401, 'UNAUTHORIZED', 'Authentication required');
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return error(c, 400, 'INVALID_BODY', 'Request body must be valid JSON');
  }

  const parsed = createChannelSchema.safeParse(body);
  if (!parsed.success) {
    return error(c, 400, 'INVALID_CHANNEL', 'Invalid channel name: must be lowercase alphanumeric with hyphens');
  }

  try {
    const channel = await upsertChannel(c.env.NOTIFICATIONS_KV, parsed.data.name);
    return success(c, channel, 201);
  } catch (err) {
    console.error(err);
    return error(c, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
});
