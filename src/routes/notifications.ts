import { Hono } from 'hono';
import { z } from 'zod';
import { hub, type AppEnv } from '../context';
import { assertScope, readerCred, requireAuth } from '../lib/auth';
import { decodeCursor, encodeCursor } from '../lib/cursor';
import { ApiError, ok, readJson, validationError } from '../lib/http';
import { prepareBody } from '../lib/sanitize';
import { feedQuerySchema, idSchema, listQuerySchema, patchSchema } from '../lib/schemas';
import { OPEN_SOURCES } from '../push/delivery';
import type { JsonObject, NotificationPatch } from '../types';
import { parseChannel } from './channels';

export const notificationRoutes = new Hono<AppEnv>();

function parseId(raw: string | undefined): string {
  const parsed = idSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError(404, 'NOT_FOUND', 'Notification not found');
  return parsed.data;
}

// ─── Reads (public channels need no token; private ones need read access) ────

function readDenied(): ApiError {
  return new ApiError(401, 'UNAUTHORIZED', 'Invalid, expired or revoked token', undefined, {
    'WWW-Authenticate': 'Bearer',
  });
}

notificationRoutes.get('/feed', async (c) => {
  const parsed = feedQuerySchema.safeParse(c.req.query());
  if (!parsed.success) throw validationError(parsed.error, 'INVALID_QUERY');
  const { channels, since, limit } = parsed.data;
  const cfg = c.get('cfg');

  const read = await hub(c.env).feed(channels, since ?? null, limit, await readerCred(c));
  if (!read.ok) throw readDenied();
  const result = read.value;
  return ok(c, { items: result.items, deleted: result.deleted, cleared: result.cleared }, 200, {
    cursor: String(result.cursor),
    hasMore: result.hasMore,
    reset: result.reset,
    missing: result.missing,
    pollAfter: result.hasMore ? 0 : cfg.minPollIntervalSeconds,
  });
});

/**
 * Real-time: a WebSocket that first sends the same catch-up pages as /feed
 * ("sync" messages) and then pushes every change ("changes" messages).
 */
notificationRoutes.get('/ws', async (c) => {
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
    throw new ApiError(
      426,
      'UPGRADE_REQUIRED',
      'Connect with a WebSocket client (Upgrade: websocket); use GET /feed for plain HTTP',
      undefined,
      { Upgrade: 'websocket' },
    );
  }
  const parsed = feedQuerySchema.safeParse(c.req.query());
  if (!parsed.success) throw validationError(parsed.error, 'INVALID_QUERY');
  const { channels, since } = parsed.data;
  const cred = await readerCred(c);

  const params = new URLSearchParams({ channels: channels.join(',') });
  if (since !== undefined) params.set('since', String(since));
  const headers = new Headers({ Upgrade: 'websocket' });
  if (cred && 'master' in cred) headers.set('x-nm-master', '1');
  else if (cred) headers.set('x-nm-token-hash', cred.tokenHash);
  const res = await hub(c.env).fetch(new Request(`https://hub/ws?${params}`, { headers }));
  if (res.status !== 101 || !res.webSocket) {
    if (res.status === 401) throw readDenied();
    if (res.status === 503) {
      throw new ApiError(503, 'UNAVAILABLE', 'Too many open connections; retry later or poll /feed', undefined, {
        'Retry-After': res.headers.get('Retry-After') ?? '60',
      });
    }
    throw new ApiError(500, 'INTERNAL_ERROR', 'Could not open the real-time connection');
  }
  return new Response(null, { status: 101, webSocket: res.webSocket });
});

notificationRoutes.get('/notifications/:channel', async (c) => {
  const channel = parseChannel(c.req.param('channel'));
  const parsed = listQuerySchema.safeParse(c.req.query());
  if (!parsed.success) throw validationError(parsed.error, 'INVALID_QUERY');
  const { type, limit, order, cursor } = parsed.data;
  const after = cursor ? decodeCursor(cursor, order, type) : undefined;

  const read = await hub(c.env).listNotifications(channel, { type, limit, order, after }, await readerCred(c));
  if (!read.ok) throw readDenied();
  const result = read.value;
  if (!result) throw new ApiError(404, 'NOT_FOUND', `Channel '${channel}' not found`);

  return ok(c, result.items, 200, {
    count: result.items.length,
    cursor: result.next ? encodeCursor(result.next, order, type) : undefined,
    hasMore: result.hasMore,
  });
});

notificationRoutes.get('/notifications/:channel/:id', async (c) => {
  const channel = parseChannel(c.req.param('channel'));
  const id = parseId(c.req.param('id'));
  const read = await hub(c.env).getNotification(channel, id, await readerCred(c));
  if (!read.ok) throw readDenied();
  if (!read.value) throw new ApiError(404, 'NOT_FOUND', 'Notification not found');
  return ok(c, read.value);
});

const openedSchema = z.strictObject({ source: z.enum(OPEN_SOURCES).default('inbox') });

/**
 * Counts an "opened" for the delivery report. Called by the service worker, apps and
 * inboxes; open to every origin and rate limited like the public reads.
 */
notificationRoutes.post('/notifications/:channel/:id/opened', async (c) => {
  const channel = parseChannel(c.req.param('channel'));
  const id = parseId(c.req.param('id'));
  const hasBody = (c.req.header('content-length') ?? '') !== '0' && !!c.req.header('content-type');
  const parsed = openedSchema.safeParse(hasBody ? await readJson(c) : {});
  if (!parsed.success) throw validationError(parsed.error);
  const read = await hub(c.env).recordOpen(channel, id, parsed.data.source, await readerCred(c));
  if (!read.ok) throw readDenied();
  if (!read.value) throw new ApiError(404, 'NOT_FOUND', 'Notification not found');
  return ok(c, { recorded: true });
});

// ─── Authenticated ────────────────────────────────────────────────────────────

notificationRoutes.get('/notifications/:channel/:id/delivery', requireAuth('publish'), async (c) => {
  const channel = parseChannel(c.req.param('channel'));
  assertScope(c.get('principal'), 'publish', channel);
  const id = parseId(c.req.param('id'));
  const report = await hub(c.env).deliveryReport(channel, id);
  if (!report) throw new ApiError(404, 'NOT_FOUND', 'Notification not found');
  return ok(c, report);
});

notificationRoutes.patch('/notifications/:channel/:id', requireAuth('publish'), async (c) => {
  const channel = parseChannel(c.req.param('channel'));
  assertScope(c.get('principal'), 'publish', channel);
  const id = parseId(c.req.param('id'));
  const parsed = patchSchema.safeParse(await readJson(c));
  if (!parsed.success) throw validationError(parsed.error);
  const { format, body, data, ...rest } = parsed.data;

  const patch: NotificationPatch = { ...rest };
  if (data !== undefined) patch.data = data as JsonObject | null;
  if (body !== undefined) {
    const prepared = await prepareBody(body, format ?? 'html');
    if (!prepared.bodyText && !/<img\b/i.test(prepared.body)) {
      throw new ApiError(400, 'INVALID_BODY', 'body: has no visible content after removing unsafe HTML');
    }
    patch.body = prepared.body;
    patch.bodyText = prepared.bodyText;
  }

  const notif = await hub(c.env).updateNotification(channel, id, patch);
  if (!notif) throw new ApiError(404, 'NOT_FOUND', 'Notification not found');
  return ok(c, notif);
});

notificationRoutes.delete('/notifications/:channel/:id', requireAuth('publish'), async (c) => {
  const channel = parseChannel(c.req.param('channel'));
  assertScope(c.get('principal'), 'publish', channel);
  const id = parseId(c.req.param('id'));
  const deleted = await hub(c.env).deleteNotification(channel, id);
  if (!deleted) throw new ApiError(404, 'NOT_FOUND', 'Notification not found');
  return ok(c, { deleted: true });
});

notificationRoutes.delete('/notifications/:channel', requireAuth('manage'), async (c) => {
  const channel = parseChannel(c.req.param('channel'));
  assertScope(c.get('principal'), 'manage', channel);
  const deleted = await hub(c.env).clearChannel(channel);
  if (deleted === null) throw new ApiError(404, 'NOT_FOUND', `Channel '${channel}' not found`);
  return ok(c, { deleted });
});
