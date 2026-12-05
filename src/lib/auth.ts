import { createMiddleware } from 'hono/factory';
import { apiKeyEnabled } from '../config';
import { hub, type AppContext, type AppEnv } from '../context';
import { channelMatches, type Principal, type ReaderCred, type Scope } from '../types';
import { KEY_PREFIX, SESSION_PREFIX, safeEqual, sha256Hex } from './crypto';
import { ApiError } from './http';

/**
 * Write requests resolve their token through the hub. The result is cached per
 * isolate for a short time, so a revoked key or session can keep writing on
 * another isolate for at most this long. Reads are always checked by the hub
 * itself and see revocations immediately.
 */
const PRINCIPAL_CACHE_MS = 60_000;
const principalCache = new Map<string, { principal: Principal | null; checkedAt: number }>();

export function forgetToken(tokenHash: string): void {
  principalCache.delete(tokenHash);
}

export function clearPrincipalCache(): void {
  principalCache.clear();
}

export function bearerToken(c: AppContext): string | null {
  const header = c.req.header('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

function unauthorized(message = 'Invalid or expired token'): ApiError {
  return new ApiError(401, 'UNAUTHORIZED', message, undefined, { 'WWW-Authenticate': 'Bearer' });
}

/**
 * Credentials for read endpoints, checked by the hub in the same request.
 * Accepts `Authorization: Bearer` or `?token=` (browsers cannot set headers on WebSockets).
 */
export async function readerCred(c: AppContext): Promise<ReaderCred> {
  const token = bearerToken(c) ?? c.req.query('token') ?? null;
  if (!token) return null;
  if (token.length > 512) throw unauthorized();
  const cfg = c.get('cfg');
  if (apiKeyEnabled(cfg) && (await safeEqual(token, cfg.apiKey))) return { master: true };
  if (token.startsWith(SESSION_PREFIX) || token.startsWith(KEY_PREFIX)) return { tokenHash: await sha256Hex(token) };
  throw unauthorized();
}

/** Resolves the Authorization header of a write request. */
export async function resolvePrincipal(c: AppContext): Promise<Principal | null> {
  const token = bearerToken(c);
  if (!token || token.length > 512) return null;
  const cfg = c.get('cfg');
  if (apiKeyEnabled(cfg) && (await safeEqual(token, cfg.apiKey))) {
    return { kind: 'admin', via: 'api_key', expiresAt: null };
  }
  if (!token.startsWith(SESSION_PREFIX) && !token.startsWith(KEY_PREFIX)) return null;

  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const cached = principalCache.get(tokenHash);
  if (cached && now - cached.checkedAt < PRINCIPAL_CACHE_MS) {
    const p = cached.principal;
    return p && (p.expiresAt === null || p.expiresAt > now) ? p : null;
  }
  const principal = await hub(c.env).resolveToken(tokenHash);
  if (principalCache.size > 1000) principalCache.clear();
  principalCache.set(tokenHash, { principal, checkedAt: now });
  return principal;
}

/** Throws 403 unless the principal has `scope` (and, if given, access to `channel`). */
export function assertScope(p: Principal, scope: Scope | 'admin', channel?: string): void {
  if (p.kind === 'admin') return;
  if (scope === 'admin') {
    throw new ApiError(403, 'FORBIDDEN', 'Only the master API key or a panel session can do this');
  }
  if (!p.scopes.includes(scope)) {
    throw new ApiError(403, 'FORBIDDEN', `This key lacks the "${scope}" scope`);
  }
  if (channel !== undefined && !channelMatches(channel, p.channels)) {
    throw new ApiError(403, 'FORBIDDEN', `This key has no access to channel '${channel}'`);
  }
}

/** Requires a valid token with `scope`; channel-level checks happen in the route. */
export const requireAuth = (scope: Scope | 'admin') =>
  createMiddleware<AppEnv>(async (c, next) => {
    const principal = await resolvePrincipal(c);
    if (!principal) {
      throw unauthorized('Authentication required: send "Authorization: Bearer <API key or session token>"');
    }
    assertScope(principal, scope);
    c.set('principal', principal);
    await next();
  });
