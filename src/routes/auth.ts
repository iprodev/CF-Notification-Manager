import { Hono } from 'hono';
import { uiLoginEnabled } from '../config';
import { hub, type AppEnv } from '../context';
import { forgetSession, requireAuth } from '../lib/auth';
import { newSessionToken, safeEqual, sha256Hex } from '../lib/crypto';
import { ApiError, clientIp, ok, readJson, validationError } from '../lib/http';
import { loginSchema } from '../lib/schemas';

export const authRoutes = new Hono<AppEnv>();

authRoutes.post('/auth/login', async (c) => {
  const cfg = c.get('cfg');
  if (!uiLoginEnabled(cfg)) {
    throw new ApiError(
      503,
      'NOT_CONFIGURED',
      'Panel login is disabled: set UI_USERNAME and a UI_PASSWORD secret of at least 8 characters',
    );
  }

  const parsed = loginSchema.safeParse(await readJson(c));
  if (!parsed.success) throw validationError(parsed.error);

  // Compare both fields every time so timing does not reveal which one was wrong.
  const [userOk, passOk] = await Promise.all([
    safeEqual(parsed.data.username, cfg.uiUsername),
    safeEqual(parsed.data.password, cfg.uiPassword),
  ]);

  const token = newSessionToken();
  const result = await hub(c.env).login(clientIp(c), userOk && passOk, await sha256Hex(token), cfg.sessionTtlSeconds);

  if (result.status === 'locked') {
    throw new ApiError(
      429,
      'RATE_LIMITED',
      `Too many failed logins. Try again in ${result.retryAfterSeconds} seconds`,
      undefined,
      {
        'Retry-After': String(result.retryAfterSeconds),
      },
    );
  }
  if (result.status === 'invalid') {
    throw new ApiError(
      401,
      'UNAUTHORIZED',
      `Invalid credentials (${result.attemptsLeft} attempts left before a temporary lock)`,
    );
  }
  return ok(c, { token, expiresAt: result.expiresAt });
});

authRoutes.post('/auth/logout', requireAuth, async (c) => {
  const auth = c.get('auth');
  if (auth.via === 'session' && auth.tokenHash) {
    await hub(c.env).revokeSession(auth.tokenHash);
    forgetSession(auth.tokenHash);
  }
  return ok(c, { loggedOut: auth.via === 'session' });
});

authRoutes.get('/auth/session', requireAuth, (c) => {
  const auth = c.get('auth');
  return ok(c, { via: auth.via, expiresAt: auth.expiresAt });
});
