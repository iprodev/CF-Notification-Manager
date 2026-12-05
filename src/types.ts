export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export const NOTIFICATION_TYPES = ['info', 'success', 'warning', 'error'] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export interface Notification {
  id: string;
  channel: string;
  title: string;
  /** Sanitized HTML. */
  body: string;
  /** Plain-text version of `body`, for clients that cannot render HTML. */
  bodyText: string;
  type: NotificationType;
  url?: string;
  data?: JsonObject;
  /** Unix ms */
  createdAt: number;
  /** Unix ms */
  updatedAt: number;
  /** Unix ms */
  expiresAt: number;
}

export interface ChannelStats {
  total: number;
  byType: Record<NotificationType, number>;
}

export interface Channel {
  name: string;
  visibility: 'public' | 'private';
  createdAt: number;
  totalSent: number;
  lastActivityAt: number | null;
}

export interface ChannelWithStats extends Channel {
  stats: ChannelStats;
}

/** A notification body that has already been validated and sanitized. */
export interface NotificationContent {
  title: string;
  body: string;
  bodyText: string;
  type: NotificationType;
  url?: string;
  data?: JsonObject;
}

export interface PublishRequest {
  channels: string[];
  content: NotificationContent;
  ttlSeconds: number;
  maxPerChannel: number;
  idempotency?: { key: string; fingerprint: string };
}

export type PublishResult =
  { ok: true; notifications: Notification[]; replayed: boolean } | { ok: false; code: 'IDEMPOTENCY_CONFLICT' };

export interface NotificationPatch {
  title?: string;
  body?: string;
  bodyText?: string;
  type?: NotificationType;
  url?: string | null;
  data?: JsonObject | null;
}

export interface KeysetPosition {
  createdAt: number;
  /** SQLite rowid: breaks ties between notifications created in the same millisecond, in insertion order. */
  rowid: number;
}

export interface ListQuery {
  type?: NotificationType;
  limit: number;
  order: 'asc' | 'desc';
  after?: KeysetPosition;
}

export interface ListResult {
  items: Notification[];
  next?: KeysetPosition;
  hasMore: boolean;
}

export type RemovalReason = 'deleted' | 'expired' | 'evicted';
export type ClearReason = 'cleared' | 'channel_deleted' | 'access_revoked';

export interface FeedResult {
  items: Notification[];
  deleted: { channel: string; id: string; reason: RemovalReason }[];
  cleared: { channel: string; reason: ClearReason }[];
  missing: string[];
  cursor: number;
  hasMore: boolean;
  reset: boolean;
}

export type LoginResult =
  | { status: 'ok'; expiresAt: number }
  | { status: 'invalid'; attemptsLeft: number }
  | { status: 'locked'; retryAfterSeconds: number };

// ─── Access control ───────────────────────────────────────────────────────────

export const SCOPES = ['read', 'publish', 'manage'] as const;
/** read: private channels · publish: send/edit/delete notifications · manage: channels (includes read). */
export type Scope = (typeof SCOPES)[number];
export type Visibility = 'public' | 'private';

export type Principal =
  | { kind: 'admin'; via: 'api_key' | 'session'; expiresAt: number | null; tokenHash?: string }
  | {
      kind: 'key';
      keyId: string;
      name: string;
      scopes: Scope[];
      /** Channel names or prefixes ending in "*"; ["*"] means every channel. */
      channels: string[];
      expiresAt: number | null;
      tokenHash: string;
    };

/** How a read request identified itself: the master API key, a token hash, or nothing. */
export type ReaderCred = { master: true } | { tokenHash: string } | null;

export type ReadResult<T> = { ok: true; value: T } | { ok: false; code: 'UNAUTHORIZED' };

export interface ApiKeyInfo {
  id: string;
  name: string;
  /** Last characters of the token, to recognise it. */
  hint: string;
  scopes: Scope[];
  channels: string[];
  createdAt: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export function channelMatches(channel: string, patterns: string[]): boolean {
  return patterns.some((p) => p === '*' || p === channel || (p.endsWith('*') && channel.startsWith(p.slice(0, -1))));
}

export function principalCanRead(p: Principal | null, channel: string, visibility: Visibility): boolean {
  if (visibility === 'public') return true;
  if (!p) return false;
  if (p.kind === 'admin') return true;
  return (p.scopes.includes('read') || p.scopes.includes('manage')) && channelMatches(channel, p.channels);
}

export interface ScheduledInfo {
  id: string;
  /** Null when sent to every channel the creator may publish to (resolved at each send). */
  channels: string[] | null;
  title: string;
  body: string;
  bodyText: string;
  type: NotificationType;
  url?: string;
  data?: JsonObject;
  ttl: number;
  /** Next send (Unix ms). */
  sendAt: number;
  repeat: import('./schedule').Repeat | null;
  sentCount: number;
  lastSentAt: number | null;
  createdAt: number;
  /** "admin" (master key or panel session) or the id of the key that created it. */
  createdBy: string;
}

export interface ScheduleRequest {
  channels: string[] | null;
  content: NotificationContent;
  ttlSeconds: number;
  maxPerChannel: number;
  sendAt: number;
  repeat: import('./schedule').Repeat | null;
  createdBy: string;
  idempotency?: { key: string; fingerprint: string };
}

export type ScheduleResult =
  { ok: true; scheduled: ScheduledInfo; replayed: boolean } | { ok: false; code: 'IDEMPOTENCY_CONFLICT' | 'LIMIT' };
