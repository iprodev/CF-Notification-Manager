import { Hono } from 'hono';
import { z } from 'zod';
import { hub, type AppEnv } from '../context';
import { assertScope, requireAuth } from '../lib/auth';
import { ApiError, ok, readJson, validationError } from '../lib/http';
import { channelName, createChannelSchema } from '../lib/schemas';
import { channelMatches } from '../types';

export const channelRoutes = new Hono<AppEnv>();

export function parseChannel(raw: string | undefined): string {
  const parsed = channelName.safeParse(raw);
  if (!parsed.success)
    throw new ApiError(400, 'INVALID_CHANNEL', `channel: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  return parsed.data;
}

const visibilitySchema = z.strictObject({ visibility: z.enum(['public', 'private']) });

channelRoutes.get('/channels', requireAuth('manage'), async (c) => {
  const p = c.get('principal');
  const channels = await hub(c.env).listChannels();
  return ok(c, p.kind === 'admin' ? channels : channels.filter((ch) => channelMatches(ch.name, p.channels)));
});

channelRoutes.post('/channels', requireAuth('manage'), async (c) => {
  const parsed = createChannelSchema.safeParse(await readJson(c));
  if (!parsed.success) throw validationError(parsed.error);
  assertScope(c.get('principal'), 'manage', parsed.data.name);
  const { channel, created } = await hub(c.env).createChannel(parsed.data.name, parsed.data.visibility);
  return ok(c, channel, created ? 201 : 200, { created });
});

channelRoutes.patch('/channels/:channel', requireAuth('manage'), async (c) => {
  const name = parseChannel(c.req.param('channel'));
  assertScope(c.get('principal'), 'manage', name);
  const parsed = visibilitySchema.safeParse(await readJson(c));
  if (!parsed.success) throw validationError(parsed.error);
  const channel = await hub(c.env).setVisibility(name, parsed.data.visibility);
  if (!channel) throw new ApiError(404, 'NOT_FOUND', `Channel '${name}' not found`);
  return ok(c, channel);
});

channelRoutes.get('/channels/:channel/stats', requireAuth('manage'), async (c) => {
  const name = parseChannel(c.req.param('channel'));
  assertScope(c.get('principal'), 'manage', name);
  const ch = await hub(c.env).getChannel(name);
  if (!ch) throw new ApiError(404, 'NOT_FOUND', `Channel '${name}' not found`);
  return ok(c, { channel: name, visibility: ch.visibility, ...ch.stats });
});

channelRoutes.delete('/channels/:channel', requireAuth('manage'), async (c) => {
  const name = parseChannel(c.req.param('channel'));
  assertScope(c.get('principal'), 'manage', name);
  const removed = await hub(c.env).deleteChannel(name);
  if (removed === null) throw new ApiError(404, 'NOT_FOUND', `Channel '${name}' not found`);
  return ok(c, { deleted: true, notificationsRemoved: removed });
});
