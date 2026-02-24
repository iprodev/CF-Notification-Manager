import type { Context } from 'hono';
import type { Env } from '../types';

/**
 * Validates Authorization: Bearer <token> header. Accepts either:
 *   - A raw API key matching API_KEY env var (if non-empty)
 *   - btoa(username:password) matching UI_USERNAME / UI_PASSWORD env vars
 */
export function isAuthorized(c: Context<{ Bindings: Env }>): boolean {
  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;

  const token = authHeader.slice(7);

  // Check raw API key (if configured)
  if (c.env.API_KEY && c.env.API_KEY.length > 0 && token === c.env.API_KEY) return true;

  // Check base64-encoded username:password
  let decoded: string;
  try {
    decoded = atob(token);
  } catch {
    return false;
  }

  // Split on first colon only — passwords may contain colons
  const colonIdx = decoded.indexOf(':');
  if (colonIdx === -1) return false;

  const username = decoded.slice(0, colonIdx);
  const password = decoded.slice(colonIdx + 1);

  return username === c.env.UI_USERNAME && password === c.env.UI_PASSWORD;
}
