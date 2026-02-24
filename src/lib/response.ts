import type { Context, Env as HonoEnv } from 'hono';
import type { PaginationMeta } from '../types';

export function success<T, E extends HonoEnv = HonoEnv>(
  c: Context<E>,
  data: T,
  status: 200 | 201 = 200,
  meta?: PaginationMeta,
) {
  const body: { success: true; data: T; meta?: PaginationMeta } = { success: true, data };
  if (meta !== undefined) body.meta = meta;
  return c.json(body, status);
}

export function error<E extends HonoEnv = HonoEnv>(
  c: Context<E>,
  status: 400 | 401 | 404 | 405 | 500,
  code: string,
  message: string,
) {
  return c.json({ success: false, error: { code, message } }, status);
}
