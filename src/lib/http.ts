import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { ZodError } from 'zod';

export type ErrorCode =
  | 'INVALID_BODY'
  | 'INVALID_CHANNEL'
  | 'INVALID_QUERY'
  | 'INVALID_CURSOR'
  | 'NOT_FOUND'
  | 'METHOD_NOT_ALLOWED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'RATE_LIMITED'
  | 'NOT_CONFIGURED'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'UPGRADE_REQUIRED'
  | 'UNAVAILABLE'
  | 'INTERNAL_ERROR';

export interface ErrorDetail {
  path: string;
  message: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: ErrorCode,
    message: string,
    readonly details?: ErrorDetail[],
    readonly headers?: Record<string, string>,
  ) {
    super(message);
  }
}

export interface Meta {
  [key: string]: unknown;
}

export function ok<T>(c: Context, data: T, status: ContentfulStatusCode = 200, meta?: Meta): Response {
  const body: { success: true; data: T; meta?: Meta } = { success: true, data };
  if (meta !== undefined) body.meta = meta;
  return c.json(body, status);
}

export function errorBody(code: ErrorCode, message: string, details?: ErrorDetail[]) {
  const error: { code: ErrorCode; message: string; details?: ErrorDetail[] } = { code, message };
  if (details && details.length > 0) error.details = details;
  return { success: false as const, error };
}

export function zodDetails(err: ZodError): ErrorDetail[] {
  return err.issues.map((i) => ({ path: i.path.map(String).join('.') || '(root)', message: i.message }));
}

/** Converts a ZodError into a 400 ApiError. Channel-name problems get INVALID_CHANNEL. */
export function validationError(err: ZodError, fallback: 'INVALID_BODY' | 'INVALID_QUERY' = 'INVALID_BODY'): ApiError {
  const details = zodDetails(err);
  const channelFields = new Set(['channel', 'channels', 'name']);
  // A missing channel parameter is a malformed request; a malformed name is INVALID_CHANNEL.
  const isChannel = err.issues.some((i) => channelFields.has(String(i.path[0])) && i.code !== 'invalid_type');
  const first = details[0];
  const message = first ? `${first.path}: ${first.message}` : 'Invalid request';
  return new ApiError(400, isChannel ? 'INVALID_CHANNEL' : fallback, message, details);
}

export const MAX_BODY_BYTES = 64 * 1024;

/** Reads and parses a JSON request body with size and content-type checks. */
export async function readJson(c: Context): Promise<unknown> {
  const declared = Number(c.req.header('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) {
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', `Request body must be at most ${MAX_BODY_BYTES} bytes`);
  }
  const type = c.req.header('content-type') ?? '';
  if (!/^application\/(.+\+)?json\b/i.test(type)) {
    throw new ApiError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
  }
  const text = await c.req.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', `Request body must be at most ${MAX_BODY_BYTES} bytes`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(400, 'INVALID_BODY', 'Request body must be valid JSON');
  }
}

export function clientIp(c: Context): string {
  return c.req.header('cf-connecting-ip') ?? c.req.header('x-real-ip') ?? 'unknown';
}
