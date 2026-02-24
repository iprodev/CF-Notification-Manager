import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import type { Env } from './types';
import { notifyRouter } from './routes/notify';
import { notificationsRouter } from './routes/notifications';
import { channelsRouter } from './routes/channels';
import { authRouter } from './routes/auth';
import { renderUI } from './ui';

const app = new Hono<{ Bindings: Env }>();

// CORS on all routes (handles OPTIONS preflight automatically with 204)
app.use(
  '*',
  cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
  }),
);

// Management UI — path configurable via UI_PATH env var (default: '/')
app.use('*', async (c, next) => {
  if (c.req.method === 'GET' && c.req.path === (c.env.UI_PATH || '/')) {
    return c.html(renderUI());
  }
  return next();
});

// API routes
app.route('/', authRouter);
app.route('/', notifyRouter);
app.route('/', notificationsRouter);
app.route('/', channelsRouter);

// 404 fallback
app.notFound((c) =>
  c.json(
    { success: false, error: { code: 'NOT_FOUND', message: 'Route not found' } },
    404,
  ),
);

// Error fallback — handles HTTPException (e.g. 405 Method Not Allowed from Hono router)
app.onError((err, c) => {
  if (err instanceof HTTPException) {
    const status = err.status;
    const code =
      status === 405 ? 'METHOD_NOT_ALLOWED' :
      status === 404 ? 'NOT_FOUND' :
      status === 400 ? 'INVALID_BODY' :
      'INTERNAL_ERROR';
    return c.json({ success: false, error: { code, message: err.message } }, status);
  }
  console.error(err);
  return c.json(
    { success: false, error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' } },
    500,
  );
});

export default app;
