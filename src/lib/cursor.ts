import type { KeysetPosition, NotificationType } from '../types';
import { ApiError } from './http';
import { base64UrlDecode, base64UrlEncode } from './crypto';

/**
 * Opaque list cursor. It pins the sort order and type filter it was created
 * with, so reusing it with different parameters is rejected instead of
 * silently returning a wrong page.
 */
interface CursorPayload {
  v: 1;
  o: 'asc' | 'desc';
  ty: NotificationType | null;
  t: number;
  r: number;
}

export function encodeCursor(pos: KeysetPosition, order: 'asc' | 'desc', type: NotificationType | undefined): string {
  const payload: CursorPayload = { v: 1, o: order, ty: type ?? null, t: pos.createdAt, r: pos.rowid };
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
}

export function decodeCursor(
  cursor: string,
  order: 'asc' | 'desc',
  type: NotificationType | undefined,
): KeysetPosition {
  let payload: CursorPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(cursor))) as CursorPayload;
  } catch {
    throw new ApiError(400, 'INVALID_CURSOR', 'cursor is not valid; use meta.cursor from a previous response');
  }
  if (payload?.v !== 1 || !Number.isSafeInteger(payload.t) || !Number.isSafeInteger(payload.r)) {
    throw new ApiError(400, 'INVALID_CURSOR', 'cursor is not valid; use meta.cursor from a previous response');
  }
  if (payload.o !== order || payload.ty !== (type ?? null)) {
    throw new ApiError(
      400,
      'INVALID_CURSOR',
      'cursor was created with a different order or type filter; repeat the same query parameters',
    );
  }
  return { createdAt: payload.t, rowid: payload.r };
}
