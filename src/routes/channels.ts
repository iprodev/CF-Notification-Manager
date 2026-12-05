import { Hono } from 'hono';
import { hub, type AppEnv } from '../context';
import { requireAuth } from '../lib/auth';
import { ApiError, ok, readJson, validationError } from '../lib/http';
import { channelName, createChannelSchema } from '../lib/schemas';

export const channelRoutes = new Hono<AppEnv>();

export function parseChannel(raw: string | undefined): string {
  const parsed = channelName.safeParse(raw);
  if (!parsed.success)
    throw new ApiError(400, 'INVALID_CHANNEL', `channel: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  return parsed.data;
}

channelRoutes.get('/channels', requireAuth, async (c) => {
  return ok(c, await hub(c.env).listChannels());
});

channelRoutes.post('/channels', requireAuth, async (c) => {
  const parsed = createChannelSchema.safeParse(await readJson(c));
  if (!parsed.success) throw validationError(parsed.error);
  const { channel, created } = await hub(c.env).createChannel(parsed.data.name);
  return ok(c, channel, created ? 201 : 200, { created });
});

channelRoutes.get('/channels/:channel/stats', requireAuth, async (c) => {
  const name = parseChannel(c.req.param('channel'));
  const ch = await hub(c.env).getChannel(name);
  if (!ch) throw new ApiError(404, 'NOT_FOUND', `Channel '${name}' not found`);
  return ok(c, { channel: name, ...ch.stats });
});

channelRoutes.delete('/channels/:channel', requireAuth, async (c) => {
  const name = parseChannel(c.req.param('channel'));
  const removed = await hub(c.env).deleteChannel(name);
  if (removed === null) throw new ApiError(404, 'NOT_FOUND', `Channel '${name}' not found`);
  return ok(c, { deleted: true, notificationsRemoved: removed });
});
