import { Hono } from 'hono';
import type { Env } from '../types';
import { success, error } from '../lib/response';

export const authRouter = new Hono<{ Bindings: Env }>();

authRouter.post('/auth/login', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return error(c, 400, 'INVALID_BODY', 'Request body must be valid JSON');
  }

  if (
    typeof body !== 'object' ||
    body === null ||
    typeof (body as Record<string, unknown>).username !== 'string' ||
    typeof (body as Record<string, unknown>).password !== 'string'
  ) {
    return error(c, 400, 'INVALID_BODY', 'username and password are required');
  }

  const { username, password } = body as { username: string; password: string };

  if (username !== c.env.UI_USERNAME || password !== c.env.UI_PASSWORD) {
    return error(c, 401, 'UNAUTHORIZED', 'Invalid credentials');
  }

  const token = btoa(`${username}:${password}`);
  return success(c, { token });
});
