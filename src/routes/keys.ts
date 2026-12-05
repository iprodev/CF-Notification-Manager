import { Hono } from 'hono';
import { z } from 'zod';
import { hub, type AppEnv } from '../context';
import { clearPrincipalCache, requireAuth } from '../lib/auth';
import { newKeyId, newKeyToken, sha256Hex } from '../lib/crypto';
import { ApiError, ok, readJson, validationError } from '../lib/http';
import { SCOPES } from '../types';

export const keyRoutes = new Hono<AppEnv>();

/** A channel name, a prefix ending in "*", or "*" for every channel. */
export const CHANNEL_PATTERN = /^(\*|[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?|[a-z0-9][a-z0-9-]{0,62}\*)$/;
export const MAX_KEYS = 1000;

const createKeySchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  scopes: z
    .array(z.enum(SCOPES))
    .min(1)
    .transform((s) => [...new Set(s)]),
  channels: z
    .array(z.string().regex(CHANNEL_PATTERN, 'must be a channel name, a prefix ending in "*", or "*"'))
    .min(1)
    .max(50)
    .transform((s) => [...new Set(s)]),
  expiresInDays: z.number().int().min(1).max(3650).optional(),
});

keyRoutes.get('/keys', requireAuth('admin'), async (c) => {
  return ok(c, await hub(c.env).listKeys());
});

keyRoutes.post('/keys', requireAuth('admin'), async (c) => {
  const parsed = createKeySchema.safeParse(await readJson(c));
  if (!parsed.success) throw validationError(parsed.error);
  const existing = await hub(c.env).listKeys();
  if (existing.filter((k) => k.revokedAt === null).length >= MAX_KEYS) {
    throw new ApiError(400, 'INVALID_BODY', `At most ${MAX_KEYS} active keys; revoke unused ones first`);
  }
  const { name, scopes, channels, expiresInDays } = parsed.data;
  const token = newKeyToken();
  const key = await hub(c.env).createKey({
    id: newKeyId(),
    name,
    tokenHash: await sha256Hex(token),
    hint: token.slice(-4),
    scopes,
    channels,
    expiresAt: expiresInDays ? Date.now() + expiresInDays * 86_400_000 : null,
  });
  // The token is only ever returned here; only its hash is stored.
  return ok(c, { key, token }, 201);
});

keyRoutes.delete('/keys/:id', requireAuth('admin'), async (c) => {
  const id = c.req.param('id');
  if (!/^key_[A-Za-z0-9_-]{6,40}$/.test(id)) throw new ApiError(404, 'NOT_FOUND', 'Key not found');
  const key = await hub(c.env).revokeKey(id);
  if (!key) throw new ApiError(404, 'NOT_FOUND', 'Key not found');
  // This isolate forgets the key at once; others within PRINCIPAL_CACHE_MS.
  clearPrincipalCache();
  return ok(c, key);
});
