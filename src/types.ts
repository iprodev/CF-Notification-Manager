export interface Notification {
  id: string;
  channel: string;
  title: string;
  body: string;
  type: 'info' | 'success' | 'warning' | 'error';
  data?: Record<string, unknown>;
  createdAt: number;
  expiresAt: number;
}

export interface Channel {
  name: string;
  createdAt: number;
  totalSent: number;
}

export interface ListOptions {
  type?: 'info' | 'success' | 'warning' | 'error';
  limit: number;
  cursor?: string;
  order: 'asc' | 'desc';
}

export interface PaginationMeta {
  count: number;
  cursor?: string;
  hasMore: boolean;
}

export interface Env {
  NOTIFICATIONS_KV: KVNamespace;
  MAX_NOTIFICATIONS_PER_CHANNEL: string;
  DEFAULT_TTL_SECONDS: string;
  MAX_TTL_SECONDS: string;
  UI_USERNAME: string;
  UI_PASSWORD: string;
  UI_PATH: string;
  API_KEY: string;
}
