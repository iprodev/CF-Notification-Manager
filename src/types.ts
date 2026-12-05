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
export type ClearReason = 'cleared' | 'channel_deleted';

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
