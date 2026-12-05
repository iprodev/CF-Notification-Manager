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
import { notifyRoutes } from './routes/notify';

export { NotificationHub } from './hub';

/** Every API route. Used for 405 responses and checked against docs/openapi.mjs in tests. */
export const ROUTES: ReadonlyArray<{ method: string; path: string; auth: boolean }> = [
  { method: 'GET', path: '/health', auth: false },
  { method: 'POST', path: '/auth/login', auth: false },
  { method: 'POST', path: '/auth/logout', auth: true },
  { method: 'GET', path: '/auth/session', auth: true },
  { method: 'GET', path: '/channels', auth: true },
  { method: 'POST', path: '/channels', auth: true },
  { method: 'GET', path: '/channels/:channel/stats', auth: true },
  { method: 'DELETE', path: '/channels/:channel', auth: true },
  { method: 'POST', path: '/notify', auth: true },
  { method: 'POST', path: '/broadcast', auth: true },
  { method: 'GET', path: '/feed', auth: false },
  { method: 'GET', path: '/ws', auth: false },
  { method: 'GET', path: '/notifications/:channel', auth: false },
  { method: 'DELETE', path: '/notifications/:channel', auth: true },
  { method: 'GET', path: '/notifications/:channel/:id', auth: false },
  { method: 'PATCH', path: '/notifications/:channel/:id', auth: true },
  { method: 'DELETE', path: '/notifications/:channel/:id', auth: true },
];

const PUBLIC_READ = /^\/(feed|ws|health|notifications\/[^/]+(\/[^/]+)?)\/?$/;
export const publicLimiter = new FixedWindowLimiter(60_000);

function isPublicRead(c: AppContext): boolean {
  if (!PUBLIC_READ.test(c.req.path)) return false;
  const method = c.req.method;
  if (method === 'GET' || method === 'HEAD') return true;
  return method === 'OPTIONS' && (c.req.header('access-control-request-method') ?? 'GET').toUpperCase() === 'GET';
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
    allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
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
app.route('/', channelRoutes);
app.route('/', notifyRoutes);
app.route('/', notificationRoutes);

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
