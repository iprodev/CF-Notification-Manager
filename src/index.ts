import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { VERSION, getConfig } from './config';
import type { AppContext, AppEnv } from './context';
import { ApiError, clientIp, errorBody, ok } from './lib/http';
import { FixedWindowLimiter } from './lib/limiter';
import { authRoutes } from './routes/auth';
import { channelRoutes } from './routes/channels';
import { notificationRoutes } from './routes/notifications';
import { keyRoutes } from './routes/keys';
import { notifyRoutes } from './routes/notify';
import { pushRoutes } from './routes/push';
import { scheduledRoutes } from './routes/scheduled';
import { templateRoutes } from './routes/templates';
import { telegramRoutes } from './routes/telegram';
import { webhookRoutes } from './routes/webhooks';
import type { Scope } from './types';

export { NotificationHub } from './hub';

/**
 * Every API route and the credentials it needs. Used for 405 responses and
 * checked against docs/openapi.mjs in tests.
 * - none: no token
 * - optional: public channels need no token; private channels need a token with read access
 * - any: any valid token
 * - read / publish / manage: a scoped key with that scope (the master key and sessions have all)
 * - admin: only the master API key or a panel session
 * - webhook: Telegram only (secret header)
 */
export type RouteAuth = 'none' | 'optional' | 'any' | Scope | 'admin' | 'webhook';
export const ROUTES: ReadonlyArray<{ method: string; path: string; auth: RouteAuth }> = [
  { method: 'GET', path: '/health', auth: 'none' },
  { method: 'POST', path: '/auth/login', auth: 'none' },
  { method: 'POST', path: '/auth/logout', auth: 'any' },
  { method: 'GET', path: '/auth/session', auth: 'any' },
  { method: 'GET', path: '/keys', auth: 'admin' },
  { method: 'POST', path: '/keys', auth: 'admin' },
  { method: 'DELETE', path: '/keys/:id', auth: 'admin' },
  { method: 'GET', path: '/channels', auth: 'manage' },
  { method: 'POST', path: '/channels', auth: 'manage' },
  { method: 'GET', path: '/channels/:channel/stats', auth: 'manage' },
  { method: 'PATCH', path: '/channels/:channel', auth: 'manage' },
  { method: 'DELETE', path: '/channels/:channel', auth: 'manage' },
  { method: 'POST', path: '/notify', auth: 'publish' },
  { method: 'POST', path: '/broadcast', auth: 'publish' },
  { method: 'GET', path: '/feed', auth: 'optional' },
  { method: 'GET', path: '/ws', auth: 'optional' },
  { method: 'GET', path: '/notifications/:channel', auth: 'optional' },
  { method: 'DELETE', path: '/notifications/:channel', auth: 'manage' },
  { method: 'GET', path: '/notifications/:channel/:id', auth: 'optional' },
  { method: 'GET', path: '/notifications/:channel/:id/delivery', auth: 'publish' },
  { method: 'POST', path: '/notifications/:channel/:id/opened', auth: 'optional' },
  { method: 'PATCH', path: '/notifications/:channel/:id', auth: 'publish' },
  { method: 'DELETE', path: '/notifications/:channel/:id', auth: 'publish' },
  { method: 'GET', path: '/push/config', auth: 'none' },
  { method: 'POST', path: '/push/subscriptions', auth: 'optional' },
  { method: 'POST', path: '/push/unsubscribe', auth: 'none' },
  { method: 'POST', path: '/push/devices', auth: 'optional' },
  { method: 'POST', path: '/push/devices/unregister', auth: 'none' },
  { method: 'GET', path: '/push/stats', auth: 'admin' },
  { method: 'GET', path: '/templates', auth: 'publish' },
  { method: 'GET', path: '/templates/:name', auth: 'publish' },
  { method: 'PUT', path: '/templates/:name', auth: 'manage' },
  { method: 'DELETE', path: '/templates/:name', auth: 'manage' },
  { method: 'POST', path: '/scheduled', auth: 'publish' },
  { method: 'GET', path: '/scheduled', auth: 'publish' },
  { method: 'GET', path: '/scheduled/:id', auth: 'publish' },
  { method: 'DELETE', path: '/scheduled/:id', auth: 'publish' },
  { method: 'GET', path: '/telegram', auth: 'admin' },
  { method: 'POST', path: '/telegram/setup', auth: 'admin' },
  { method: 'POST', path: '/telegram/subscriptions', auth: 'manage' },
  { method: 'DELETE', path: '/telegram/subscriptions/:channel/:chatId', auth: 'manage' },
  { method: 'POST', path: '/telegram/webhook', auth: 'webhook' },
  { method: 'GET', path: '/webhooks', auth: 'admin' },
  { method: 'POST', path: '/webhooks', auth: 'admin' },
  { method: 'GET', path: '/webhooks/:id', auth: 'admin' },
  { method: 'PATCH', path: '/webhooks/:id', auth: 'admin' },
  { method: 'DELETE', path: '/webhooks/:id', auth: 'admin' },
  { method: 'POST', path: '/webhooks/:id/test', auth: 'admin' },
];

const PUBLIC_READ = /^\/(feed|ws|health|push\/config|notifications\/[^/]+(\/[^/]+)?)\/?$/;
/** Writes any web page may make: subscribing to push notifications and reporting opens. */
const PUBLIC_WRITE =
  /^\/(push\/(subscriptions|unsubscribe|devices|devices\/unregister)|notifications\/[^/]+\/[^/]+\/opened)\/?$/;
export const publicLimiter = new FixedWindowLimiter(60_000);

/** Endpoints open to every origin and rate limited per IP. */
function isPublicRead(c: AppContext): boolean {
  const method = c.req.method;
  const preflight =
    method === 'OPTIONS' ? (c.req.header('access-control-request-method') ?? 'GET').toUpperCase() : null;
  if (PUBLIC_READ.test(c.req.path)) return method === 'GET' || method === 'HEAD' || preflight === 'GET';
  if (PUBLIC_WRITE.test(c.req.path)) return method === 'POST' || preflight === 'POST';
  return false;
}

export const app = new Hono<AppEnv>();

app.use('*', async (c, next) => {
  c.set('cfg', getConfig(c.env));
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  if (!c.res.headers.has('Cache-Control')) c.header('Cache-Control', 'no-store');
});

app.use(
  '*',
  cors({
    origin: (origin, c) => {
      if (isPublicRead(c as AppContext)) return '*';
      const allowed = (c as AppContext).get('cfg').adminCorsOrigins;
      return allowed.includes('*') || allowed.includes(origin) ? origin : null;
    },
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
    exposeHeaders: ['Retry-After', 'Idempotency-Replayed'],
    maxAge: 86_400,
  }),
);

// Public reads are rate limited per IP before they can reach the Durable Object.
app.use('*', async (c, next) => {
  if (c.req.method !== 'OPTIONS' && isPublicRead(c) && c.req.path !== '/health') {
    const wait = publicLimiter.check(clientIp(c), c.get('cfg').publicRateLimitPerMinute);
    if (wait > 0) {
      throw new ApiError(
        429,
        'RATE_LIMITED',
        `Too many requests; retry after ${wait} seconds and poll less often`,
        undefined,
        {
          'Retry-After': String(wait),
        },
      );
    }
  }
  await next();
});

app.get('/health', (c) => ok(c, { status: 'ok', version: VERSION }));

app.route('/', authRoutes);
app.route('/', keyRoutes);
app.route('/', channelRoutes);
app.route('/', notifyRoutes);
app.route('/', notificationRoutes);
app.route('/', pushRoutes);
app.route('/', telegramRoutes);
app.route('/', templateRoutes);
app.route('/', scheduledRoutes);
app.route('/', webhookRoutes);

// 405 for known paths with an unsupported method.
for (const path of new Set(ROUTES.map((r) => r.path))) {
  const allow = ROUTES.filter((r) => r.path === path).map((r) => r.method);
  app.all(path, (c) => {
    c.header('Allow', [...allow, 'OPTIONS'].join(', '));
    return c.json(
      errorBody('METHOD_NOT_ALLOWED', `Method ${c.req.method} is not allowed; use ${allow.join(', ')}`),
      405,
    );
  });
}

app.notFound((c) =>
  c.json(errorBody('NOT_FOUND', 'Route not found. API docs: /docs/ — machine-readable: /openapi.json, /llms.txt'), 404),
);

app.onError((err, c) => {
  if (err instanceof ApiError) {
    for (const [k, v] of Object.entries(err.headers ?? {})) c.header(k, v);
    return c.json(errorBody(err.code, err.message, err.details), err.status);
  }
  if (err instanceof HTTPException) {
    const status = err.status;
    const code =
      status === 404 ? 'NOT_FOUND' : status === 401 ? 'UNAUTHORIZED' : status < 500 ? 'INVALID_BODY' : 'INTERNAL_ERROR';
    return c.json(errorBody(code, err.message || 'Request failed'), status);
  }
  console.error('Unhandled error', err);
  return c.json(errorBody('INTERNAL_ERROR', 'An unexpected error occurred'), 500);
});

export default app;
