export declare const SDK_VERSION: string;

export type NotificationType = 'info' | 'success' | 'warning' | 'error';

export interface Notification {
  id: string;
  channel: string;
  title: string;
  /** Sanitized HTML. Sanitize again before inserting into a page. */
  body: string;
  /** Plain-text version of `body`. */
  bodyText: string;
  type: NotificationType;
  url?: string;
  data?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface Channel {
  name: string;
  createdAt: number;
  totalSent: number;
  lastActivityAt: number | null;
  stats: { total: number; byType: Record<NotificationType, number> };
}

export interface FeedResult {
  items: Notification[];
  deleted: { channel: string; id: string; reason: 'deleted' | 'expired' | 'evicted' }[];
  cleared: { channel: string; reason: 'cleared' | 'channel_deleted' }[];
  cursor: string;
  hasMore: boolean;
  reset: boolean;
  missing: string[];
  pollAfter: number;
}

export interface SyncResult {
  notifications: Notification[];
  added: Notification[];
  updated: Notification[];
  removed: string[];
  changed: boolean;
  pollAfter: number;
  missing: string[];
}

export interface FeedSyncState {
  version?: number;
  channels: string[];
  cursor?: string;
  items: Notification[];
}

export interface FeedSyncOptions {
  state?: FeedSyncState;
  /** Changes per request, 1-100 (also the snapshot size). Default 50. */
  limit?: number;
}

export interface ContentInput {
  title: string;
  body: string;
  format?: 'html' | 'text';
  type?: NotificationType;
  url?: string;
  data?: Record<string, unknown>;
  /** Seconds, at least 60. */
  ttl?: number;
}

export interface NotifyInput extends ContentInput {
  channel: string;
}

export type BroadcastInput = ContentInput & ({ channels: string[]; all?: never } | { all: true; channels?: never });

export interface NotificationPatch {
  title?: string;
  body?: string;
  format?: 'html' | 'text';
  type?: NotificationType;
  url?: string | null;
  data?: Record<string, unknown> | null;
}

export interface ClientOptions {
  apiKey?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  headers?: Record<string, string>;
}

export interface WriteOptions {
  idempotencyKey?: string;
}

export declare class NotificationAPIError extends Error {
  constructor(
    code: string,
    message: string,
    extra?: { status?: number; details?: { path: string; message: string }[]; retryAfter?: number },
  );
  readonly code: string;
  readonly status: number;
  /** @deprecated use `status` */
  readonly httpStatus: number;
  readonly details: { path: string; message: string }[];
  readonly retryAfter?: number;
}

export declare class NotificationClient {
  constructor(baseUrl: string, options?: ClientOptions);

  feed(channels: string[], options?: { since?: string; limit?: number }): Promise<FeedResult>;
  sync(channels: string[], options?: FeedSyncOptions): FeedSync;
  getNotifications(
    channel: string,
    options?: { type?: NotificationType; limit?: number; order?: 'asc' | 'desc'; cursor?: string },
  ): Promise<{ data: Notification[]; meta: { count: number; cursor?: string; hasMore: boolean } }>;
  getNotification(channel: string, id: string): Promise<Notification>;
  iterateNotifications(
    channel: string,
    options?: { type?: NotificationType; order?: 'asc' | 'desc' },
  ): AsyncGenerator<Notification>;
  getNotificationsFromChannels(
    channels: string[],
    options?: { type?: NotificationType; limit?: number },
  ): Promise<{ notifications: Notification[]; errors: string[]; missing: string[] }>;
  health(): Promise<{ status: string; version: string }>;

  notify(input: NotifyInput, options?: WriteOptions): Promise<Notification>;
  broadcast(
    input: BroadcastInput,
    options?: WriteOptions,
  ): Promise<{ sent: number; channels: string[]; notifications: { channel: string; id: string }[] }>;
  updateNotification(channel: string, id: string, patch: NotificationPatch): Promise<Notification>;
  deleteNotification(channel: string, id: string): Promise<void>;
  clearChannel(channel: string): Promise<number>;
  listChannels(): Promise<Channel[]>;
  createChannel(name: string): Promise<Channel>;
  deleteChannel(name: string): Promise<number>;
  getChannelStats(name: string): Promise<{ channel: string; total: number; byType: Record<NotificationType, number> }>;
}

export declare class FeedSync {
  constructor(client: NotificationClient, channels: string[], options?: FeedSyncOptions);
  readonly client: NotificationClient;
  readonly channels: string[];
  readonly cursor: string | undefined;
  readonly notifications: Notification[];
  readonly missing: string[];
  readonly pollAfter: number;
  exportState(): FeedSyncState;
  toJSON(): FeedSyncState;
  sync(): Promise<SyncResult>;
  watch(
    onChange: (result: SyncResult) => void,
    options?: { onError?: (error: Error) => void; pauseWhenHidden?: boolean; minIntervalSeconds?: number },
  ): () => void;
  /** Real-time over WebSocket, falling back to watch() where WebSocket is missing. */
  live(
    onChange: (result: SyncResult) => void,
    options?: {
      onError?: (error: Error) => void;
      onStatus?: (status: 'connecting' | 'live' | 'offline') => void;
      pauseWhenHidden?: boolean;
      heartbeatSeconds?: number;
      WebSocket?: typeof WebSocket;
    },
  ): () => void;
}
