import { Hono } from 'hono';
import type { Env } from '../types';
import { channelParamSchema, listQuerySchema, patchNotificationSchema } from '../lib/schema';
import { success, error } from '../lib/response';
import { isAuthorized } from '../lib/auth';
import {
  getNotification,
  listNotifications,
  updateNotification,
  deleteNotification,
  deleteAllForChannel,
  getChannel,
} from '../lib/kv';

export const notificationsRouter = new Hono<{ Bindings: Env }>();

// GET /notifications/:channel/:id  (must be registered before /:channel)
notificationsRouter.get('/notifications/:channel/:id', async (c) => {
  try {
    const channelResult = channelParamSchema.safeParse(c.req.param('channel'));
    if (!channelResult.success) {
      return error(c, 400, 'INVALID_CHANNEL', 'Invalid channel name');
    }
    const channel = channelResult.data;
    const id = c.req.param('id');

    const notif = await getNotification(c.env.NOTIFICATIONS_KV, channel, id);
    if (!notif) return error(c, 404, 'NOT_FOUND', 'Notification not found');

    return success(c, notif);
  } catch (err) {
    console.error(err);
    return error(c, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
});

// GET /notifications/:channel
notificationsRouter.get('/notifications/:channel', async (c) => {
  try {
    const channelResult = channelParamSchema.safeParse(c.req.param('channel'));
    if (!channelResult.success) {
      return error(c, 400, 'INVALID_CHANNEL', 'Invalid channel name');
    }
    const channel = channelResult.data;

    const ch = await getChannel(c.env.NOTIFICATIONS_KV, channel);
    if (!ch) return error(c, 404, 'NOT_FOUND', `Channel '${channel}' not found`);

    const queryResult = listQuerySchema.safeParse(c.req.query());
    if (!queryResult.success) {
      return error(c, 400, 'INVALID_BODY', queryResult.error.errors[0]?.message ?? 'Invalid query params');
    }

    const opts = queryResult.data;
    const result = await listNotifications(c.env.NOTIFICATIONS_KV, channel, {
      type: opts.type,
      limit: opts.limit,
      cursor: opts.cursor,
      order: opts.order,
    });

    return success(c, result.items, 200, {
      count: result.items.length,
      cursor: result.cursor,
      hasMore: result.hasMore,
    });
  } catch (err) {
    console.error(err);
    return error(c, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
});

// PATCH /notifications/:channel/:id
notificationsRouter.patch('/notifications/:channel/:id', async (c) => {
  if (!isAuthorized(c)) return error(c, 401, 'UNAUTHORIZED', 'Authentication required');
  try {
    const channelResult = channelParamSchema.safeParse(c.req.param('channel'));
    if (!channelResult.success) {
      return error(c, 400, 'INVALID_CHANNEL', 'Invalid channel name');
    }
    const channel = channelResult.data;
    const id = c.req.param('id');

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return error(c, 400, 'INVALID_BODY', 'Request body must be valid JSON');
    }

    const parsed = patchNotificationSchema.safeParse(body);
    if (!parsed.success) {
      return error(c, 400, 'INVALID_BODY', parsed.error.errors[0]?.message ?? 'Invalid request body');
    }

    const notif = await updateNotification(c.env.NOTIFICATIONS_KV, channel, id, parsed.data);
    if (!notif) return error(c, 404, 'NOT_FOUND', 'Notification not found');

    return success(c, notif);
  } catch (err) {
    console.error(err);
    return error(c, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
});

// DELETE /notifications/:channel/:id  (must be registered before /:channel)
notificationsRouter.delete('/notifications/:channel/:id', async (c) => {
  if (!isAuthorized(c)) return error(c, 401, 'UNAUTHORIZED', 'Authentication required');
  try {
    const channelResult = channelParamSchema.safeParse(c.req.param('channel'));
    if (!channelResult.success) {
      return error(c, 400, 'INVALID_CHANNEL', 'Invalid channel name');
    }
    const channel = channelResult.data;
    const id = c.req.param('id');

    const deleted = await deleteNotification(c.env.NOTIFICATIONS_KV, channel, id);
    if (!deleted) return error(c, 404, 'NOT_FOUND', 'Notification not found');

    return success(c, { deleted: true });
  } catch (err) {
    console.error(err);
    return error(c, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
});

// DELETE /notifications/:channel
notificationsRouter.delete('/notifications/:channel', async (c) => {
  if (!isAuthorized(c)) return error(c, 401, 'UNAUTHORIZED', 'Authentication required');
  try {
    const channelResult = channelParamSchema.safeParse(c.req.param('channel'));
    if (!channelResult.success) {
      return error(c, 400, 'INVALID_CHANNEL', 'Invalid channel name');
    }
    const channel = channelResult.data;

    const ch = await getChannel(c.env.NOTIFICATIONS_KV, channel);
    if (!ch) return error(c, 404, 'NOT_FOUND', `Channel '${channel}' not found`);

    const deleted = await deleteAllForChannel(c.env.NOTIFICATIONS_KV, channel);
    return success(c, { deleted });
  } catch (err) {
    console.error(err);
    return error(c, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
  }
});
