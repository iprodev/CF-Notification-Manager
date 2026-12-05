import { createMiddleware } from 'hono/factory';
import { apiKeyEnabled } from '../config';
import { hub, type AppContext, type AppEnv, type AuthInfo } from '../context';
import { SESSION_PREFIX, safeEqual, sha256Hex } from './crypto';
import { ApiError } from './http';

/**
 * Session validity is cached per isolate for a short time so a busy admin
 * panel does not double its Durable Object requests. A revoked session can
 * therefore stay usable on another isolate for at most this long.
 */
const SESSION_CACHE_MS = 60_000;
const sessionCache = new Map<string, { expiresAt: number; checkedAt: number }>();

export function forgetSession(tokenHash: string): void {
  sessionCache.delete(tokenHash);
}

export function clearSessionCache(): void {
  sessionCache.clear();
}

export function bearerToken(c: AppContext): string | null {
  const header = c.req.header('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

export async function authenticate(c: AppContext): Promise<AuthInfo | null> {
  const token = bearerToken(c);
  if (!token || token.length > 512) return null;
  const cfg = c.get('cfg');

  if (token.startsWith(SESSION_PREFIX)) {
    const tokenHash = await sha256Hex(token);
    const now = Date.now();
    const cached = sessionCache.get(tokenHash);
    if (cached && now - cached.checkedAt < SESSION_CACHE_MS) {
      return cached.expiresAt > now ? { via: 'session', expiresAt: cached.expiresAt, tokenHash } : null;
    }
    const expiresAt = await hub(c.env).validateSession(tokenHash);
    if (expiresAt === null) {
      sessionCache.delete(tokenHash);
      return null;
    }
    if (sessionCache.size > 1000) sessionCache.clear();
    sessionCache.set(tokenHash, { expiresAt, checkedAt: now });
    return { via: 'session', expiresAt, tokenHash };
  }

  if (apiKeyEnabled(cfg) && (await safeEqual(token, cfg.apiKey))) {
    return { via: 'api_key', expiresAt: null };
  }
  return null;
}

export const requireAuth = createMiddleware<AppEnv>(async (c, next) => {
  const auth = await authenticate(c);
  if (!auth) {
    throw new ApiError(
      401,
      'UNAUTHORIZED',
      'Authentication required: send "Authorization: Bearer <API key or session token>"',
      undefined,
      {
        'WWW-Authenticate': 'Bearer',
      },
    );
  }
  c.set('auth', auth);
  await next();
});
