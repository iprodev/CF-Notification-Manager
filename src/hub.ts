import { DurableObject } from 'cloudflare:workers';
import { MAX_SCHEDULED, SCHEDULED_SCHEMA, nextOccurrence, type Repeat } from './schedule';
import { MAX_TEMPLATES, TEMPLATES_SCHEMA, templateVariables, type Template, type TemplateInput } from './templates';
import {
  DEVICE_SCHEMA,
  PUSH_SCHEMA,
  PushService,
  type PushStats,
  type TelegramSubscription,
  type WebPushSubscribeInput,
  type WebPushSubscribeResult,
} from './push/service';
import { DELIVERY_SCHEMA, deliveryReport, recordOpen, type DeliveryReport, type OpenSource } from './push/delivery';
import {
  WEBHOOKS_SCHEMA,
  type Webhook,
  type WebhookInput,
  type WebhookPatch,
  type WebhookSendResult,
} from './push/webhooks';
import {
  channelMatches,
  principalCanRead,
  type ApiKeyInfo,
  type Principal,
  type ReadResult,
  type ReaderCred,
  type Scope,
  type Visibility,
} from './types';
import type {
  ScheduleRequest,
  ScheduleResult,
  ScheduledInfo,
  ChannelWithStats,
  JsonObject,
  ClearReason,
  FeedResult,
  ListQuery,
  ListResult,
  LoginResult,
  Notification,
  NotificationContent,
  NotificationPatch,
  NotificationType,
  PublishRequest,
  PublishResult,
  RemovalReason,
} from './types';

/** Expired rows are purged in batches at most this often (keeps alarm count low). */
const PURGE_GAP_MS = 5 * 60_000;
/** Housekeeping (sessions, tombstones, idempotency keys) runs at least this often while there is data. */
const HOUSEKEEPING_INTERVAL_MS = 6 * 60 * 60_000;
const PURGE_BATCH = 1000;
/** Channel names are WebSocket tags when a socket follows at most this many channels. */
const MAX_TAGS_PER_SOCKET = 10;
const MULTI_TAG = 'ch:*';
const MAX_SOCKETS = 10_000;
const MAX_SYNC_PAGES = 50;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_LOCK_MS = 15 * 60_000;
/** Tombstones are kept this long, so feed clients that were offline can still learn about removals. */
const DEFAULT_TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value);
INSERT OR IGNORE INTO meta (key, value) VALUES ('seq', 0), ('tombstone_floor', 0);

CREATE TABLE IF NOT EXISTS channels (
  name TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  total_sent INTEGER NOT NULL DEFAULT 0,
  last_seq INTEGER NOT NULL DEFAULT 0,
  last_activity_at INTEGER,
  n_info INTEGER NOT NULL DEFAULT 0,
  n_success INTEGER NOT NULL DEFAULT 0,
  n_warning INTEGER NOT NULL DEFAULT 0,
  n_error INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  body_text TEXT NOT NULL,
  url TEXT,
  data TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS notif_by_channel_time ON notifications (channel, created_at);
CREATE INDEX IF NOT EXISTS notif_by_channel_type_time ON notifications (channel, type, created_at);
CREATE INDEX IF NOT EXISTS notif_by_channel_seq ON notifications (channel, seq);
CREATE INDEX IF NOT EXISTS notif_by_expiry ON notifications (expires_at);

CREATE TABLE IF NOT EXISTS tombstones (
  seq INTEGER PRIMARY KEY,
  channel TEXT NOT NULL,
  notification_id TEXT,
  reason TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tomb_by_channel_seq ON tombstones (channel, seq);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS login_attempts (
  ip TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  window_start INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS idempotency (
  key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  response TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS notif_count_insert AFTER INSERT ON notifications BEGIN
  UPDATE channels SET
    n_info = n_info + (NEW.type = 'info'),
    n_success = n_success + (NEW.type = 'success'),
    n_warning = n_warning + (NEW.type = 'warning'),
    n_error = n_error + (NEW.type = 'error')
  WHERE name = NEW.channel;
END;

CREATE TRIGGER IF NOT EXISTS notif_count_delete AFTER DELETE ON notifications BEGIN
  UPDATE channels SET
    n_info = n_info - (OLD.type = 'info'),
    n_success = n_success - (OLD.type = 'success'),
    n_warning = n_warning - (OLD.type = 'warning'),
    n_error = n_error - (OLD.type = 'error')
  WHERE name = OLD.channel;
END;

CREATE TRIGGER IF NOT EXISTS notif_count_retype AFTER UPDATE OF type ON notifications
WHEN OLD.type <> NEW.type BEGIN
  UPDATE channels SET
    n_info = n_info - (OLD.type = 'info') + (NEW.type = 'info'),
    n_success = n_success - (OLD.type = 'success') + (NEW.type = 'success'),
    n_warning = n_warning - (OLD.type = 'warning') + (NEW.type = 'warning'),
    n_error = n_error - (OLD.type = 'error') + (NEW.type = 'error')
  WHERE name = NEW.channel;
END;
`;

/** Schema changes after version 1, applied in order (meta.schema holds the current version). */
const MIGRATIONS: string[] = [
  // v2: access control
  `ALTER TABLE channels ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public';
   ALTER TABLE channels ADD COLUMN reopened_seq INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE IF NOT EXISTS api_keys (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     token_hash TEXT NOT NULL UNIQUE,
     hint TEXT NOT NULL,
     scopes TEXT NOT NULL,
     channels TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     expires_at INTEGER,
     last_used_at INTEGER,
     revoked_at INTEGER
   );`,
  // v3: push delivery (Web Push and Telegram)
  PUSH_SCHEMA,
  // v4: FCM devices, templates, scheduled notifications
  DEVICE_SCHEMA + TEMPLATES_SCHEMA + SCHEDULED_SCHEMA,
  // v5: delivery reports and outgoing webhooks
  DELIVERY_SCHEMA + WEBHOOKS_SCHEMA,
];

const KEY_TOUCH_INTERVAL_MS = 60 * 60_000;
const KEY_RETENTION_MS = 30 * 24 * 60 * 60_000;
/** Close code sent when a socket's credentials were revoked or expired. */
const CLOSE_UNAUTHORIZED = 4001;

type Row = Record<string, SqlStorageValue>;

/** One change, collected during a transaction and pushed to WebSocket clients after it commits. */
type Change =
  | { seq: number; channel: string; notification: Notification }
  | { seq: number; channel: string; removedId: string; reason: RemovalReason }
  | { seq: number; channel: string; clearReason: ClearReason };

interface SocketAttachment {
  channels: string[];
  connectedAt: number;
  principal: Principal | null;
}

interface KeyRow extends Row {
  id: string;
  name: string;
  token_hash: string;
  hint: string;
  scopes: string;
  channels: string;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

function toKeyInfo(r: KeyRow): ApiKeyInfo {
  return {
    id: r.id,
    name: r.name,
    hint: r.hint,
    scopes: JSON.parse(r.scopes) as Scope[],
    channels: JSON.parse(r.channels) as string[],
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    lastUsedAt: r.last_used_at,
    revokedAt: r.revoked_at,
  };
}

interface NotificationRow extends Row {
  id: string;
  channel: string;
  type: string;
  title: string;
  body: string;
  body_text: string;
  url: string | null;
  data: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
  seq: number;
}

interface ChannelRow extends Row {
  name: string;
  visibility: string;
  reopened_seq: number;
  created_at: number;
  total_sent: number;
  last_seq: number;
  last_activity_at: number | null;
  n_info: number;
  n_success: number;
  n_warning: number;
  n_error: number;
}

function toNotification(r: NotificationRow): Notification {
  const n: Notification = {
    id: r.id,
    channel: r.channel,
    title: r.title,
    body: r.body,
    bodyText: r.body_text,
    type: r.type as NotificationType,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    expiresAt: r.expires_at,
  };
  if (r.url !== null) n.url = r.url;
  if (r.data !== null) n.data = JSON.parse(r.data) as JsonObject;
  return n;
}

function toChannel(r: ChannelRow): ChannelWithStats {
  const byType = { info: r.n_info, success: r.n_success, warning: r.n_warning, error: r.n_error };
  return {
    name: r.name,
    visibility: r.visibility === 'private' ? 'private' : 'public',
    createdAt: r.created_at,
    totalSent: r.total_sent,
    lastActivityAt: r.last_activity_at,
    stats: { total: r.n_info + r.n_success + r.n_warning + r.n_error, byType },
  };
}

interface ScheduledRow extends Row {
  id: string;
  channels: string | null;
  content: string;
  ttl_seconds: number;
  max_per_channel: number;
  send_at: number;
  anchor: number;
  repeat: string | null;
  occurrence: number;
  sent_count: number;
  last_sent_at: number | null;
  created_at: number;
  created_by: string;
}

function toScheduled(r: ScheduledRow): ScheduledInfo {
  const content = JSON.parse(r.content) as NotificationContent;
  return {
    id: r.id,
    channels: r.channels ? (JSON.parse(r.channels) as string[]) : null,
    ...content,
    ttl: r.ttl_seconds,
    sendAt: r.send_at,
    repeat: r.repeat ? (JSON.parse(r.repeat) as Repeat) : null,
    sentCount: r.sent_count,
    lastSentAt: r.last_sent_at,
    createdAt: r.created_at,
    createdBy: r.created_by,
  };
}

function toTemplate(r: Row): Template {
  const t = {
    name: r.name as string,
    description: (r.description as string | null) ?? null,
    title: r.title as string,
    body: r.body as string,
    format: (r.format === 'text' ? 'text' : 'html') as 'html' | 'text',
    type: r.type as NotificationType,
    url: (r.url as string | null) ?? null,
    data: r.data ? (JSON.parse(r.data as string) as JsonObject) : null,
    ttl: (r.ttl as number | null) ?? null,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
  return { ...t, variables: templateVariables(t.title, t.body, t.url) };
}

function base64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function placeholders(n: number): string {
  return new Array(n).fill('?').join(', ');
}

/**
 * Single source of truth for channels, notifications, sessions and login throttling.
 * One instance ("main") serves the whole deployment; SQLite gives strong consistency,
 * atomic counters and indexed queries.
 */
export class NotificationHub extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private changes: Change[] = [];
  private readonly push: PushService;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(SCHEMA);
      this.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema', 1)");
      for (let v = this.metaNumber('schema'); v - 1 < MIGRATIONS.length; v++) {
        this.ctx.storage.transactionSync(() => {
          this.sql.exec(MIGRATIONS[v - 1]!);
          this.sql.exec("UPDATE meta SET value = ? WHERE key = 'schema'", v + 1);
        });
      }
    });
    // Heartbeats are answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    this.push = new PushService(
      this.sql,
      env,
      {
        get: (key) => {
          const v = this.first<{ value: SqlStorageValue }>('SELECT value FROM meta WHERE key = ?', key)?.value;
          return v === undefined || v === null ? null : String(v);
        },
        set: (key, value) => {
          this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, value);
        },
      },
      (names) => this.visibilityOf(names),
    );
  }

  /** Runs `fn` in a transaction, then pushes the changes it recorded to connected WebSockets. */
  private mutate<T>(fn: () => T): T {
    this.changes = [];
    try {
      const result = this.ctx.storage.transactionSync(fn);
      this.pushChanges(this.changes);
      return result;
    } finally {
      this.changes = [];
    }
  }

  // ─── Helpers ────────────────────────────────────────────────────────────────

  private all<T extends Row>(query: string, ...params: unknown[]): T[] {
    return this.sql.exec<T>(query, ...params).toArray();
  }

  private first<T extends Row>(query: string, ...params: unknown[]): T | null {
    const rows = this.sql.exec<T>(query, ...params).toArray();
    return rows[0] ?? null;
  }

  private nextSeq(): number {
    const row = this.first<{ value: number }>("UPDATE meta SET value = value + 1 WHERE key = 'seq' RETURNING value");
    return row!.value;
  }

  private metaNumber(key: string): number {
    return (this.first<{ value: number }>('SELECT value FROM meta WHERE key = ?', key)?.value ?? 0) as number;
  }

  private channelRow(name: string): ChannelRow | null {
    return this.first<ChannelRow>('SELECT * FROM channels WHERE name = ?', name);
  }

  private countInChannel(name: string): number {
    return this.first<{ n: number }>('SELECT COUNT(*) AS n FROM notifications WHERE channel = ?', name)?.n ?? 0;
  }

  private defaultVisibility(): Visibility {
    return String(this.env.DEFAULT_CHANNEL_VISIBILITY) === 'private' ? 'private' : 'public';
  }

  private ensureChannel(name: string, now: number, visibility?: Visibility): boolean {
    if (this.first('SELECT 1 AS x FROM channels WHERE name = ?', name)) return false;
    this.sql.exec(
      'INSERT INTO channels (name, created_at, visibility) VALUES (?, ?, ?)',
      name,
      now,
      visibility ?? this.defaultVisibility(),
    );
    return true;
  }

  private visibilityOf(names: string[]): Map<string, Visibility> {
    if (names.length === 0) return new Map();
    const rows = this.all<{ name: string; visibility: string }>(
      `SELECT name, visibility FROM channels WHERE name IN (${placeholders(names.length)})`,
      ...names,
    );
    return new Map(rows.map((r) => [r.name, r.visibility === 'private' ? 'private' : 'public']));
  }

  private touchChannel(name: string, seq: number, now: number): void {
    this.sql.exec('UPDATE channels SET last_seq = ?, last_activity_at = ? WHERE name = ?', seq, now, name);
  }

  private tombstone(channel: string, id: string | null, reason: RemovalReason | ClearReason, now: number): number {
    const seq = this.nextSeq();
    this.sql.exec(
      'INSERT INTO tombstones (seq, channel, notification_id, reason, at) VALUES (?, ?, ?, ?, ?)',
      seq,
      channel,
      id,
      reason,
      now,
    );
    if (id === null) this.changes.push({ seq, channel, clearReason: reason as ClearReason });
    else this.changes.push({ seq, channel, removedId: id, reason: reason as RemovalReason });
    return seq;
  }

  private removeRows(rows: { id: string; channel: string }[], reason: RemovalReason, now: number): void {
    const lastSeqByChannel = new Map<string, number>();
    for (const r of rows) {
      this.sql.exec('DELETE FROM notifications WHERE id = ?', r.id);
      lastSeqByChannel.set(r.channel, this.tombstone(r.channel, r.id, reason, now));
    }
    for (const [channel, seq] of lastSeqByChannel) {
      this.sql.exec('UPDATE channels SET last_seq = ? WHERE name = ?', seq, channel);
    }
  }

  private evictOverflow(channel: string, maxPerChannel: number, now: number): void {
    const row = this.channelRow(channel);
    if (!row) return;
    const count = row.n_info + row.n_success + row.n_warning + row.n_error;
    const excess = count - maxPerChannel;
    if (excess <= 0) return;
    const victims = this.all<{ id: string; channel: string }>(
      'SELECT id, channel FROM notifications WHERE channel = ? ORDER BY created_at ASC, rowid ASC LIMIT ?',
      channel,
      excess,
    );
    this.removeRows(victims, 'evicted', now);
  }

  /** `pushDelayMs` spaces consecutive push batches (Telegram allows about 30 messages per second). */
  private async scheduleAlarm(pushDelayMs = 0): Promise<void> {
    const now = Date.now();
    const nextExpiry = this.first<{ t: number | null }>('SELECT MIN(expires_at) AS t FROM notifications')?.t ?? null;
    const housekeeping =
      this.first<{ n: number }>(
        `SELECT (SELECT COUNT(*) FROM (SELECT 1 FROM sessions LIMIT 1))
              + (SELECT COUNT(*) FROM (SELECT 1 FROM tombstones LIMIT 1))
              + (SELECT COUNT(*) FROM (SELECT 1 FROM idempotency LIMIT 1))
              + (SELECT COUNT(*) FROM (SELECT 1 FROM login_attempts LIMIT 1)) AS n`,
      )?.n ?? 0;

    let when: number | null = nextExpiry;
    if (housekeeping > 0) when = Math.min(when ?? Infinity, now + HOUSEKEEPING_INTERVAL_MS);
    if (when !== null) when = Math.max(when, now + PURGE_GAP_MS);
    // Push deliveries run as soon as they are due, in batches.
    const pushDue = this.push.nextDueAt(now);
    if (pushDue !== null) when = Math.min(when ?? Infinity, Math.max(pushDue, now + pushDelayMs));
    // Scheduled notifications run on time.
    const scheduledDue = this.first<{ t: number | null }>('SELECT MIN(send_at) AS t FROM scheduled')?.t ?? null;
    if (scheduledDue !== null) when = Math.min(when ?? Infinity, Math.max(scheduledDue, now));
    if (when === null) return;

    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > when) await this.ctx.storage.setAlarm(when);
  }

  // ─── Channels ───────────────────────────────────────────────────────────────

  async createChannel(name: string, visibility?: Visibility): Promise<{ channel: ChannelWithStats; created: boolean }> {
    const created = this.ensureChannel(name, Date.now(), visibility);
    return { channel: toChannel(this.channelRow(name)!), created };
  }

  async listChannels(): Promise<ChannelWithStats[]> {
    return this.all<ChannelRow>('SELECT * FROM channels ORDER BY name').map(toChannel);
  }

  async getChannel(name: string): Promise<ChannelWithStats | null> {
    const row = this.channelRow(name);
    return row ? toChannel(row) : null;
  }

  async clearChannel(name: string): Promise<number | null> {
    return this.mutate(() => {
      if (!this.channelRow(name)) return null;
      const now = Date.now();
      const removed = this.countInChannel(name);
      this.sql.exec('DELETE FROM notifications WHERE channel = ?', name);
      const seq = this.tombstone(name, null, 'cleared', now);
      this.touchChannel(name, seq, now);
      return removed;
    });
  }

  async deleteChannel(name: string): Promise<number | null> {
    return this.mutate(() => {
      if (!this.channelRow(name)) return null;
      const now = Date.now();
      const removed = this.countInChannel(name);
      this.sql.exec('DELETE FROM notifications WHERE channel = ?', name);
      this.sql.exec('DELETE FROM channels WHERE name = ?', name);
      this.push.forgetChannel(name);
      this.tombstone(name, null, 'channel_deleted', now);
      return removed;
    });
  }

  // ─── Notifications ──────────────────────────────────────────────────────────

  async publish(req: PublishRequest): Promise<PublishResult> {
    const result = this.mutate((): PublishResult => {
      const now = Date.now();

      if (req.idempotency) {
        const prior = this.first<{ fingerprint: string; response: string; created_at: number }>(
          'SELECT fingerprint, response, created_at FROM idempotency WHERE key = ?',
          req.idempotency.key,
        );
        if (prior && now - prior.created_at < IDEMPOTENCY_TTL_MS) {
          if (prior.fingerprint !== req.idempotency.fingerprint) return { ok: false, code: 'IDEMPOTENCY_CONFLICT' };
          return { ok: true, notifications: JSON.parse(prior.response) as Notification[], replayed: true };
        }
      }

      const { content } = req;
      const dataJson = content.data === undefined ? null : JSON.stringify(content.data);
      const expiresAt = now + req.ttlSeconds * 1000;
      const created: Notification[] = [];

      for (const channel of req.channels) {
        this.ensureChannel(channel, now);
        const seq = this.nextSeq();
        const id = crypto.randomUUID();
        const changeIndex = this.changes.length;
        this.sql.exec(
          `INSERT INTO notifications
             (id, channel, type, title, body, body_text, url, data, created_at, updated_at, expires_at, seq)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          channel,
          content.type,
          content.title,
          content.body,
          content.bodyText,
          content.url ?? null,
          dataJson,
          now,
          now,
          expiresAt,
          seq,
        );
        this.sql.exec(
          'UPDATE channels SET total_sent = total_sent + 1, last_seq = ?, last_activity_at = ? WHERE name = ?',
          seq,
          now,
          channel,
        );
        this.evictOverflow(channel, req.maxPerChannel, now);

        const n: Notification = {
          id,
          channel,
          title: content.title,
          body: content.body,
          bodyText: content.bodyText,
          type: content.type,
          createdAt: now,
          updatedAt: now,
          expiresAt,
        };
        if (content.url !== undefined) n.url = content.url;
        if (content.data !== undefined) n.data = content.data;
        created.push(n);
        // Insert before any eviction this publish caused, to keep changes in seq order.
        this.changes.splice(changeIndex, 0, { seq, channel, notification: n });
      }

      if (req.idempotency) {
        this.sql.exec(
          `INSERT INTO idempotency (key, fingerprint, response, created_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET fingerprint = excluded.fingerprint,
             response = excluded.response, created_at = excluded.created_at`,
          req.idempotency.key,
          req.idempotency.fingerprint,
          JSON.stringify(created),
          now,
        );
      }

      this.push.enqueue(created, now);
      return { ok: true, notifications: created, replayed: false };
    });

    if (result.ok && !result.replayed) await this.scheduleAlarm();
    return result;
  }

  async getNotification(
    channel: string,
    id: string,
    cred: ReaderCred = null,
  ): Promise<ReadResult<Notification | null>> {
    const principal = this.readerPrincipal(cred);
    if (principal === 'invalid') return { ok: false, code: 'UNAUTHORIZED' };
    if (!this.canReadChannel(principal, channel)) return { ok: true, value: null };
    const row = this.first<NotificationRow>(
      'SELECT * FROM notifications WHERE id = ? AND channel = ? AND expires_at > ?',
      id,
      channel,
      Date.now(),
    );
    return { ok: true, value: row ? toNotification(row) : null };
  }

  /** Returns null when the channel does not exist. */
  async listNotifications(
    channel: string,
    q: ListQuery,
    cred: ReaderCred = null,
  ): Promise<ReadResult<ListResult | null>> {
    const principal = this.readerPrincipal(cred);
    if (principal === 'invalid') return { ok: false, code: 'UNAUTHORIZED' };
    if (!this.canReadChannel(principal, channel)) return { ok: true, value: null };
    return { ok: true, value: this.listRows(channel, q) };
  }

  private listRows(channel: string, q: ListQuery): ListResult {
    const desc = q.order === 'desc';
    const params: unknown[] = [channel, Date.now()];
    let where = 'channel = ? AND expires_at > ?';
    if (q.type) {
      where += ' AND type = ?';
      params.push(q.type);
    }
    if (q.after) {
      where += desc
        ? ' AND (created_at < ? OR (created_at = ? AND rowid < ?))'
        : ' AND (created_at > ? OR (created_at = ? AND rowid > ?))';
      params.push(q.after.createdAt, q.after.createdAt, q.after.rowid);
    }
    const dir = desc ? 'DESC' : 'ASC';
    params.push(q.limit + 1);

    const rows = this.all<NotificationRow & { rid: number }>(
      `SELECT rowid AS rid, * FROM notifications WHERE ${where} ORDER BY created_at ${dir}, rowid ${dir} LIMIT ?`,
      ...params,
    );
    const hasMore = rows.length > q.limit;
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toNotification),
      hasMore,
      next: hasMore && last ? { createdAt: last.created_at, rowid: last.rid } : undefined,
    };
  }

  async updateNotification(channel: string, id: string, patch: NotificationPatch): Promise<Notification | null> {
    return this.mutate(() => {
      const now = Date.now();
      const row = this.first<NotificationRow>(
        'SELECT * FROM notifications WHERE id = ? AND channel = ? AND expires_at > ?',
        id,
        channel,
        now,
      );
      if (!row) return null;

      const next: NotificationRow = { ...row };
      if (patch.title !== undefined) next.title = patch.title;
      if (patch.body !== undefined) next.body = patch.body;
      if (patch.bodyText !== undefined) next.body_text = patch.bodyText;
      if (patch.type !== undefined) next.type = patch.type;
      if (patch.url !== undefined) next.url = patch.url;
      if (patch.data !== undefined) next.data = patch.data === null ? null : JSON.stringify(patch.data);
      next.seq = this.nextSeq();
      next.updated_at = now;

      this.sql.exec(
        `UPDATE notifications SET title = ?, body = ?, body_text = ?, type = ?, url = ?, data = ?,
           updated_at = ?, seq = ? WHERE id = ?`,
        next.title,
        next.body,
        next.body_text,
        next.type,
        next.url,
        next.data,
        next.updated_at,
        next.seq,
        id,
      );
      this.touchChannel(channel, next.seq, now);
      const updated = toNotification(next);
      this.changes.push({ seq: next.seq, channel, notification: updated });
      return updated;
    });
  }

  async deleteNotification(channel: string, id: string): Promise<boolean> {
    return this.mutate(() => {
      const row = this.first<{ id: string; channel: string }>(
        'SELECT id, channel FROM notifications WHERE id = ? AND channel = ?',
        id,
        channel,
      );
      if (!row) return false;
      this.removeRows([row], 'deleted', Date.now());
      return true;
    });
  }

  // ─── Feed (incremental sync for polling clients) ────────────────────────────

  async feed(
    channels: string[],
    since: number | null,
    limit: number,
    cred: ReaderCred = null,
  ): Promise<ReadResult<FeedResult>> {
    const principal = this.readerPrincipal(cred);
    if (principal === 'invalid') return { ok: false, code: 'UNAUTHORIZED' };
    return { ok: true, value: this.feedFor(channels, since, limit, principal) };
  }

  /** /feed for one principal: private channels it cannot read behave as missing. */
  private feedFor(requested: string[], since: number | null, limit: number, principal: Principal | null): FeedResult {
    const now = Date.now();
    const head = this.metaNumber('seq');
    const rows = this.all<{ name: string; last_seq: number; visibility: string; reopened_seq: number }>(
      `SELECT name, last_seq, visibility, reopened_seq FROM channels WHERE name IN (${placeholders(requested.length)})`,
      ...requested,
    );
    const existing = rows.filter((r) => principalCanRead(principal, r.name, r.visibility as Visibility));
    const blocked = new Set(rows.filter((r) => !existing.includes(r)).map((r) => r.name));
    const channels = requested.filter((c) => !blocked.has(c));
    const existingNames = new Set(existing.map((r) => r.name));
    const missing = requested.filter((c) => !existingNames.has(c));
    const empty = { deleted: [], cleared: [], missing };
    if (channels.length === 0) {
      return { ...empty, items: [], cursor: head, hasMore: false, reset: false };
    }

    const snapshot = (reset: boolean): FeedResult => ({
      ...empty,
      items: this.newestItems(channels, limit, now),
      cursor: head,
      hasMore: false,
      reset,
    });

    if (since === null) return snapshot(false);
    if (since > head || since < this.metaNumber('tombstone_floor')) return snapshot(true);

    // Fast path: nothing changed in any requested channel since the cursor.
    if (missing.length === 0 && existing.every((r) => r.last_seq <= since)) {
      return { ...empty, items: [], cursor: head, hasMore: false, reset: false };
    }

    const inList = placeholders(channels.length);
    const changed = this.all<NotificationRow>(
      `SELECT * FROM notifications WHERE channel IN (${inList}) AND seq > ? AND expires_at > ?
       ORDER BY seq ASC LIMIT ?`,
      ...channels,
      since,
      now,
      limit + 1,
    );
    const removed = this.all<{ seq: number; channel: string; notification_id: string | null; reason: string }>(
      `SELECT seq, channel, notification_id, reason FROM tombstones WHERE channel IN (${inList}) AND seq > ?
       ORDER BY seq ASC LIMIT ?`,
      ...channels,
      since,
      limit + 1,
    );

    type Change = { seq: number; row?: NotificationRow; tomb?: (typeof removed)[number] };
    const merged: Change[] = [
      ...changed.map((row) => ({ seq: row.seq, row })),
      ...removed.map((tomb) => ({ seq: tomb.seq, tomb })),
    ].sort((a, b) => a.seq - b.seq);

    const hasMore = merged.length > limit;
    const window = merged.slice(0, limit);
    const result: FeedResult = {
      ...empty,
      deleted: [],
      cleared: [],
      items: [],
      cursor: hasMore ? window[window.length - 1]!.seq : head,
      hasMore,
      reset: false,
    };
    for (const change of window) {
      if (change.row) result.items.push(toNotification(change.row));
      else if (change.tomb?.notification_id) {
        result.deleted.push({
          channel: change.tomb.channel,
          id: change.tomb.notification_id,
          reason: change.tomb.reason as RemovalReason,
        });
      } else if (change.tomb) {
        result.cleared.push({ channel: change.tomb.channel, reason: change.tomb.reason as ClearReason });
      }
    }

    // Channels that became public after the cursor: readers who could not see them before get their current items.
    const reopened = existing.filter((r) => r.reopened_seq > since).map((r) => r.name);
    if (!hasMore && reopened.length > 0) {
      const seen = new Set(result.items.map((n) => n.id));
      for (const n of this.newestItems(reopened, limit, now)) if (!seen.has(n.id)) result.items.push(n);
    }
    result.items.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
    return result;
  }

  private newestItems(channels: string[], limit: number, now: number): Notification[] {
    return this.all<NotificationRow>(
      `SELECT * FROM notifications WHERE channel IN (${placeholders(channels.length)}) AND expires_at > ?
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      ...channels,
      now,
      limit,
    ).map(toNotification);
  }

  // ─── Real-time (WebSocket hibernation) ──────────────────────────────────────

  /** Handles `/ws` upgrades forwarded by the Worker (channels already validated there). */
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/ws' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Not found', { status: 404 });
    }
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS) {
      return new Response('Too many connections', { status: 503, headers: { 'Retry-After': '60' } });
    }
    const channels = (url.searchParams.get('channels') ?? '').split(',').filter(Boolean);
    const tokenHash = request.headers.get('x-nm-token-hash');
    const cred: ReaderCred =
      request.headers.get('x-nm-master') === '1' ? { master: true } : tokenHash ? { tokenHash } : null;
    const principal = this.readerPrincipal(cred);
    if (principal === 'invalid') return new Response('Unauthorized', { status: 401 });
    const sinceRaw = url.searchParams.get('since');
    const since = sinceRaw === null ? null : Number(sinceRaw);
    if (channels.length === 0 || (since !== null && !Number.isSafeInteger(since))) {
      return new Response('Bad request', { status: 400 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const tags = channels.length <= MAX_TAGS_PER_SOCKET ? channels.map((c) => `ch:${c}`) : [MULTI_TAG];
    this.ctx.acceptWebSocket(server, tags);
    const attachment: SocketAttachment = { channels, connectedAt: Date.now(), principal };
    server.serializeAttachment(attachment);

    // Catch-up: the same pages /feed would return, so clients need no extra request.
    let cursor = since;
    for (let page = 0; page < MAX_SYNC_PAGES; page++) {
      const result = this.feedFor(channels, cursor, 100, principal);
      server.send(
        JSON.stringify({
          type: 'sync',
          data: { items: result.items, deleted: result.deleted, cleared: result.cleared },
          meta: {
            cursor: String(result.cursor),
            hasMore: result.hasMore,
            reset: result.reset,
            missing: result.missing,
          },
        }),
      );
      if (!result.hasMore) break;
      cursor = result.cursor;
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Sends committed changes to every socket that follows the affected channels. */
  private pushChanges(changes: Change[]): void {
    if (changes.length === 0) return;
    const byChannel = new Map<string, Change[]>();
    for (const c of changes) {
      const list = byChannel.get(c.channel);
      if (list) list.push(c);
      else byChannel.set(c.channel, [c]);
    }

    const visibility = this.visibilityOf([...byChannel.keys()]);
    const now = Date.now();
    const perSocket = new Map<WebSocket, Change[]>();
    const attachments = new Map<WebSocket, SocketAttachment | null>();
    const attachmentOf = (ws: WebSocket) => {
      if (!attachments.has(ws)) attachments.set(ws, ws.deserializeAttachment() as SocketAttachment | null);
      return attachments.get(ws)!;
    };
    const add = (ws: WebSocket, channel: string, list: Change[]) => {
      const principal = attachmentOf(ws)?.principal ?? null;
      if (principal?.expiresAt && principal.expiresAt <= now) {
        this.closeSocket(ws, CLOSE_UNAUTHORIZED, 'credentials expired');
        return;
      }
      // Deleted channels are no longer in the table; their final "cleared" event goes to every follower.
      if (!principalCanRead(principal, channel, visibility.get(channel) ?? 'public')) return;
      const existing = perSocket.get(ws);
      if (existing) existing.push(...list);
      else perSocket.set(ws, [...list]);
    };
    for (const [channel, list] of byChannel) {
      for (const ws of this.ctx.getWebSockets(`ch:${channel}`)) add(ws, channel, list);
    }
    for (const ws of this.ctx.getWebSockets(MULTI_TAG)) {
      for (const channel of attachmentOf(ws)?.channels ?? []) {
        const list = byChannel.get(channel);
        if (list) add(ws, channel, list);
      }
    }

    for (const [ws, list] of perSocket) {
      list.sort((a, b) => a.seq - b.seq);
      const data = {
        items: [] as Notification[],
        deleted: [] as { channel: string; id: string; reason: RemovalReason }[],
        cleared: [] as { channel: string; reason: ClearReason }[],
      };
      for (const c of list) {
        if ('notification' in c) data.items.push(c.notification);
        else if ('removedId' in c) data.deleted.push({ channel: c.channel, id: c.removedId, reason: c.reason });
        else data.cleared.push({ channel: c.channel, reason: c.clearReason });
      }
      try {
        ws.send(JSON.stringify({ type: 'changes', data, meta: { cursor: String(list[list.length - 1]!.seq) } }));
      } catch {
        // The socket is closing; the client will reconnect with its last cursor.
      }
    }
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // "ping" is answered by the auto-response; anything else is not part of the protocol.
    if (message !== 'ping') {
      ws.send(JSON.stringify({ type: 'error', message: 'Send "ping" as a heartbeat; nothing else is accepted' }));
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      /* already closed */
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, 'error');
    } catch {
      /* already closed */
    }
  }

  // ─── Sessions & login throttling ────────────────────────────────────────────

  async login(ip: string, credentialsValid: boolean, tokenHash: string, ttlSeconds: number): Promise<LoginResult> {
    const result = this.ctx.storage.transactionSync((): LoginResult => {
      const now = Date.now();
      const row = this.first<{ failures: number; window_start: number; locked_until: number }>(
        'SELECT failures, window_start, locked_until FROM login_attempts WHERE ip = ?',
        ip,
      );
      if (row && row.locked_until > now) {
        return { status: 'locked', retryAfterSeconds: Math.ceil((row.locked_until - now) / 1000) };
      }

      if (credentialsValid) {
        this.sql.exec('DELETE FROM login_attempts WHERE ip = ?', ip);
        const expiresAt = now + ttlSeconds * 1000;
        this.sql.exec(
          'INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)',
          tokenHash,
          now,
          expiresAt,
        );
        return { status: 'ok', expiresAt };
      }

      const fresh = !row || now - row.window_start > LOGIN_WINDOW_MS;
      const failures = fresh ? 1 : row.failures + 1;
      const windowStart = fresh ? now : row.window_start;
      const lockedUntil = failures >= LOGIN_MAX_FAILURES ? now + LOGIN_LOCK_MS : 0;
      this.sql.exec(
        `INSERT INTO login_attempts (ip, failures, window_start, locked_until) VALUES (?, ?, ?, ?)
         ON CONFLICT (ip) DO UPDATE SET failures = excluded.failures,
           window_start = excluded.window_start, locked_until = excluded.locked_until`,
        ip,
        failures,
        windowStart,
        lockedUntil,
      );
      if (lockedUntil) return { status: 'locked', retryAfterSeconds: Math.ceil(LOGIN_LOCK_MS / 1000) };
      return { status: 'invalid', attemptsLeft: LOGIN_MAX_FAILURES - failures };
    });
    await this.scheduleAlarm();
    return result;
  }

  async revokeSession(tokenHash: string): Promise<void> {
    this.sql.exec('DELETE FROM sessions WHERE token_hash = ?', tokenHash);
    this.closeSocketsWhere((p) => p?.tokenHash === tokenHash, 'logged out');
  }

  // ─── Access control ─────────────────────────────────────────────────────────

  /** Resolves a session token or API key hash to a principal (null if unknown, expired or revoked). */
  async resolveToken(tokenHash: string): Promise<Principal | null> {
    return this.principalFor(tokenHash);
  }

  private principalFor(tokenHash: string): Principal | null {
    const now = Date.now();
    const session = this.first<{ expires_at: number }>(
      'SELECT expires_at FROM sessions WHERE token_hash = ? AND expires_at > ?',
      tokenHash,
      now,
    );
    if (session) return { kind: 'admin', via: 'session', expiresAt: session.expires_at, tokenHash };

    const key = this.first<KeyRow>(
      `SELECT * FROM api_keys WHERE token_hash = ? AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)`,
      tokenHash,
      now,
    );
    if (!key) return null;
    if (key.last_used_at === null || now - key.last_used_at > KEY_TOUCH_INTERVAL_MS) {
      this.sql.exec('UPDATE api_keys SET last_used_at = ? WHERE id = ?', now, key.id);
    }
    const info = toKeyInfo(key);
    return {
      kind: 'key',
      keyId: info.id,
      name: info.name,
      scopes: info.scopes,
      channels: info.channels,
      expiresAt: info.expiresAt,
      tokenHash,
    };
  }

  private readerPrincipal(cred: ReaderCred): Principal | null | 'invalid' {
    if (!cred) return null;
    if ('master' in cred) return { kind: 'admin', via: 'api_key', expiresAt: null };
    return this.principalFor(cred.tokenHash) ?? 'invalid';
  }

  private canReadChannel(principal: Principal | null, channel: string): boolean {
    const row = this.channelRow(channel);
    return row !== null && principalCanRead(principal, channel, row.visibility as Visibility);
  }

  async createKey(input: {
    id: string;
    name: string;
    tokenHash: string;
    hint: string;
    scopes: Scope[];
    channels: string[];
    expiresAt: number | null;
  }): Promise<ApiKeyInfo> {
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO api_keys (id, name, token_hash, hint, scopes, channels, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      input.id,
      input.name,
      input.tokenHash,
      input.hint,
      JSON.stringify(input.scopes),
      JSON.stringify(input.channels),
      now,
      input.expiresAt,
    );
    await this.scheduleAlarm();
    return toKeyInfo(this.first<KeyRow>('SELECT * FROM api_keys WHERE id = ?', input.id)!);
  }

  async listKeys(): Promise<ApiKeyInfo[]> {
    return this.all<KeyRow>('SELECT * FROM api_keys ORDER BY created_at DESC').map(toKeyInfo);
  }

  /** Revokes a key at once: reads fail immediately and its open sockets are closed. */
  async revokeKey(id: string): Promise<ApiKeyInfo | null> {
    const row = this.first<KeyRow>('SELECT * FROM api_keys WHERE id = ?', id);
    if (!row) return null;
    if (row.revoked_at === null) {
      this.sql.exec('UPDATE api_keys SET revoked_at = ? WHERE id = ?', Date.now(), id);
      this.closeSocketsWhere((p) => p?.kind === 'key' && p.keyId === id, 'key revoked');
    }
    return toKeyInfo(this.first<KeyRow>('SELECT * FROM api_keys WHERE id = ?', id)!);
  }

  /**
   * Makes a channel public or private.
   * - private: followers that lose access get a "cleared" event (reason access_revoked); /feed lists the
   *   channel in meta.missing for them.
   * - public: the change gets a sequence number, so followers that could not read the channel receive its
   *   current items (over WebSockets now, and from /feed on their next call).
   */
  async setVisibility(name: string, visibility: Visibility): Promise<ChannelWithStats | null> {
    const row = this.channelRow(name);
    if (!row) return null;
    if (row.visibility === visibility) return toChannel(row);

    if (visibility === 'public') {
      this.mutate(() => {
        const seq = this.nextSeq();
        this.sql.exec(
          "UPDATE channels SET visibility = 'public', last_seq = ?, reopened_seq = ? WHERE name = ?",
          seq,
          seq,
          name,
        );
        for (const notification of this.newestItems([name], 100, Date.now())) {
          this.changes.push({ seq, channel: name, notification });
        }
      });
      return toChannel(this.channelRow(name)!);
    }

    this.sql.exec("UPDATE channels SET visibility = 'private' WHERE name = ?", name);
    const message = JSON.stringify({
      type: 'changes',
      data: { items: [], deleted: [], cleared: [{ channel: name, reason: 'access_revoked' }] },
      meta: { cursor: String(this.metaNumber('seq')) },
    });
    const sockets = new Set([...this.ctx.getWebSockets(`ch:${name}`), ...this.ctx.getWebSockets(MULTI_TAG)]);
    for (const ws of sockets) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (!att?.channels.includes(name) || principalCanRead(att.principal, name, 'private')) continue;
      try {
        ws.send(message);
      } catch {
        /* closing */
      }
    }
    return toChannel(this.channelRow(name)!);
  }

  private closeSocket(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      /* already closed */
    }
  }

  private closeSocketsWhere(test: (p: Principal | null) => boolean, reason: string): void {
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (test(att?.principal ?? null)) this.closeSocket(ws, CLOSE_UNAUTHORIZED, reason);
    }
  }

  // ─── Templates ──────────────────────────────────────────────────────────────

  async putTemplate(
    name: string,
    input: TemplateInput,
  ): Promise<{ ok: true; template: Template; created: boolean } | { ok: false; code: 'LIMIT' }> {
    const now = Date.now();
    const exists = this.first('SELECT 1 AS x FROM templates WHERE name = ?', name) !== null;
    if (!exists && (this.first<{ n: number }>('SELECT COUNT(*) AS n FROM templates')?.n ?? 0) >= MAX_TEMPLATES) {
      return { ok: false, code: 'LIMIT' };
    }
    this.sql.exec(
      `INSERT INTO templates (name, description, title, body, format, type, url, data, ttl, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET description = excluded.description, title = excluded.title,
         body = excluded.body, format = excluded.format, type = excluded.type, url = excluded.url,
         data = excluded.data, ttl = excluded.ttl, updated_at = excluded.updated_at`,
      name,
      input.description ?? null,
      input.title,
      input.body,
      input.format,
      input.type,
      input.url ?? null,
      input.data ? JSON.stringify(input.data) : null,
      input.ttl ?? null,
      now,
      now,
    );
    return { ok: true, template: (await this.getTemplate(name))!, created: !exists };
  }

  async getTemplate(name: string): Promise<Template | null> {
    const r = this.first<Row>('SELECT * FROM templates WHERE name = ?', name);
    return r ? toTemplate(r) : null;
  }

  async listTemplates(): Promise<Template[]> {
    return this.all<Row>('SELECT * FROM templates ORDER BY name').map(toTemplate);
  }

  async deleteTemplate(name: string): Promise<boolean> {
    const had = this.first('SELECT 1 AS x FROM templates WHERE name = ?', name) !== null;
    this.sql.exec('DELETE FROM templates WHERE name = ?', name);
    return had;
  }

  // ─── Scheduled notifications ────────────────────────────────────────────────

  async schedule(req: ScheduleRequest): Promise<ScheduleResult> {
    const now = Date.now();
    const result = this.ctx.storage.transactionSync((): ScheduleResult => {
      if (req.idempotency) {
        const prior = this.first<{ fingerprint: string; response: string; created_at: number }>(
          'SELECT fingerprint, response, created_at FROM idempotency WHERE key = ?',
          req.idempotency.key,
        );
        if (prior && now - prior.created_at < IDEMPOTENCY_TTL_MS) {
          if (prior.fingerprint !== req.idempotency.fingerprint) return { ok: false, code: 'IDEMPOTENCY_CONFLICT' };
          const id = (JSON.parse(prior.response) as { id: string }).id;
          const existing = this.scheduledRow(id);
          return {
            ok: true,
            scheduled: existing ? toScheduled(existing) : (JSON.parse(prior.response) as ScheduledInfo),
            replayed: true,
          };
        }
      }
      if ((this.first<{ n: number }>('SELECT COUNT(*) AS n FROM scheduled')?.n ?? 0) >= MAX_SCHEDULED) {
        return { ok: false, code: 'LIMIT' };
      }
      const id = `sch_${base64Url(crypto.getRandomValues(new Uint8Array(9)))}`;
      this.sql.exec(
        `INSERT INTO scheduled (id, channels, content, ttl_seconds, max_per_channel, send_at, anchor, repeat, created_at, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        req.channels ? JSON.stringify(req.channels) : null,
        JSON.stringify(req.content),
        req.ttlSeconds,
        req.maxPerChannel,
        req.sendAt,
        req.sendAt,
        req.repeat ? JSON.stringify(req.repeat) : null,
        now,
        req.createdBy,
      );
      const scheduled = toScheduled(this.scheduledRow(id)!);
      if (req.idempotency) {
        this.sql.exec(
          `INSERT INTO idempotency (key, fingerprint, response, created_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET fingerprint = excluded.fingerprint,
             response = excluded.response, created_at = excluded.created_at`,
          req.idempotency.key,
          req.idempotency.fingerprint,
          JSON.stringify(scheduled),
          now,
        );
      }
      return { ok: true, scheduled, replayed: false };
    });
    if (result.ok && !result.replayed) await this.scheduleAlarm();
    return result;
  }

  async listScheduled(): Promise<ScheduledInfo[]> {
    return this.all<ScheduledRow>('SELECT * FROM scheduled ORDER BY send_at, id').map(toScheduled);
  }

  async getScheduled(id: string): Promise<ScheduledInfo | null> {
    const row = this.scheduledRow(id);
    return row ? toScheduled(row) : null;
  }

  async cancelScheduled(id: string): Promise<boolean> {
    const had = this.scheduledRow(id) !== null;
    this.sql.exec('DELETE FROM scheduled WHERE id = ?', id);
    return had;
  }

  private scheduledRow(id: string): ScheduledRow | null {
    return this.first<ScheduledRow>('SELECT * FROM scheduled WHERE id = ?', id);
  }

  /**
   * Publishes due scheduled notifications. The creator's key is checked again at every send:
   * a revoked or expired key cancels its schedules, and channels it may no longer publish to are skipped.
   */
  private async fireScheduled(now: number): Promise<void> {
    const due = this.all<ScheduledRow>('SELECT * FROM scheduled WHERE send_at <= ? ORDER BY send_at LIMIT 20', now);
    for (const row of due) {
      let creator: Principal | null = { kind: 'admin', via: 'api_key', expiresAt: null };
      if (row.created_by !== 'admin') {
        const key = this.first<KeyRow>(
          `SELECT * FROM api_keys WHERE id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
          row.created_by,
          now,
        );
        const info = key ? toKeyInfo(key) : null;
        creator = info?.scopes.includes('publish')
          ? {
              kind: 'key',
              keyId: info.id,
              name: info.name,
              scopes: info.scopes,
              channels: info.channels,
              expiresAt: info.expiresAt,
              tokenHash: '',
            }
          : null;
      }
      if (!creator) {
        this.sql.exec('DELETE FROM scheduled WHERE id = ?', row.id);
        continue;
      }

      const listed: string[] = row.channels
        ? (JSON.parse(row.channels) as string[])
        : this.all<{ name: string }>('SELECT name FROM channels ORDER BY name').map((r) => r.name);
      const channels = creator.kind === 'key' ? listed.filter((ch) => channelMatches(ch, creator.channels)) : listed;

      // Move the schedule on before publishing, so a failure can never send twice.
      const repeat = row.repeat ? (JSON.parse(row.repeat) as Repeat) : null;
      const sent = row.sent_count + 1;
      const next = nextOccurrence(row.anchor, repeat, row.occurrence, sent, now);
      if (next) {
        this.sql.exec(
          'UPDATE scheduled SET send_at = ?, occurrence = ?, sent_count = ?, last_sent_at = ? WHERE id = ?',
          next.at,
          next.index,
          sent,
          now,
          row.id,
        );
      } else {
        this.sql.exec('DELETE FROM scheduled WHERE id = ?', row.id);
      }
      if (channels.length > 0) {
        await this.publish({
          channels: channels.slice(0, 50),
          content: JSON.parse(row.content) as NotificationContent,
          ttlSeconds: row.ttl_seconds,
          maxPerChannel: row.max_per_channel,
        });
      }
    }
  }

  // ─── Push ───────────────────────────────────────────────────────────────────

  /** VAPID public key for browsers (created on first use). */
  async pushPublicKey(origin: string): Promise<string> {
    this.push.rememberOrigin(origin);
    return (await this.push.vapid()).publicKey;
  }

  async subscribeWebPush(input: WebPushSubscribeInput, origin: string): Promise<WebPushSubscribeResult> {
    this.push.rememberOrigin(origin);
    await this.push.vapid();
    return this.push.subscribeWebPush(input, Date.now());
  }

  async unsubscribeWebPush(endpoint: string): Promise<boolean> {
    return this.push.unsubscribeWebPush(endpoint);
  }

  /** Registers a native app (FCM token) for channels. */
  async subscribeDevice(input: WebPushSubscribeInput): Promise<WebPushSubscribeResult> {
    return this.push.subscribeWebPush({ ...input, kind: 'fcm', p256dh: '', auth: '' }, Date.now());
  }

  async unsubscribeDevice(token: string): Promise<boolean> {
    return this.push.unsubscribeWebPush(token);
  }

  async pushStats(): Promise<PushStats> {
    return this.push.stats();
  }

  /** Owner link: any channel (existing or not), private ones included. */
  async linkTelegram(channel: string, chatId: string, title: string | null): Promise<'added' | 'exists' | 'limit'> {
    return this.push.addTelegram(channel, chatId, 'admin', title, Date.now());
  }

  /** Bot command: only existing public channels. */
  async subscribeTelegramChat(
    channel: string,
    chatId: string,
    title: string | null,
  ): Promise<'added' | 'exists' | 'limit' | 'not_found'> {
    const row = this.channelRow(channel);
    if (!row || row.visibility === 'private') return 'not_found';
    return this.push.addTelegram(channel, chatId, 'bot', title, Date.now());
  }

  async unlinkTelegram(channel: string, chatId: string): Promise<boolean> {
    return this.push.removeTelegram(channel, chatId);
  }

  async unlinkTelegramChat(chatId: string): Promise<number> {
    return this.push.removeTelegramChat(chatId);
  }

  async listTelegram(chatId?: string): Promise<TelegramSubscription[]> {
    return this.push.listTelegram(chatId);
  }

  async setTelegramBot(username: string): Promise<void> {
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('telegram_bot', ?)", username);
  }

  async telegramBot(): Promise<string | null> {
    return this.push.stats().telegram.botUsername;
  }

  // ─── Delivery reports ───────────────────────────────────────────────────────

  /** Null when the notification does not exist (or has expired). */
  async deliveryReport(channel: string, id: string): Promise<DeliveryReport | null> {
    if (
      !this.first(
        'SELECT 1 AS x FROM notifications WHERE id = ? AND channel = ? AND expires_at > ?',
        id,
        channel,
        Date.now(),
      )
    ) {
      return null;
    }
    return deliveryReport(this.sql, id, channel);
  }

  /** Counts one "opened" report. False when the notification does not exist or the caller may not read it. */
  async recordOpen(
    channel: string,
    id: string,
    source: OpenSource,
    cred: ReaderCred = null,
  ): Promise<ReadResult<boolean>> {
    const principal = this.readerPrincipal(cred);
    if (principal === 'invalid') return { ok: false, code: 'UNAUTHORIZED' };
    if (!this.canReadChannel(principal, channel)) return { ok: true, value: false };
    if (
      !this.first(
        'SELECT 1 AS x FROM notifications WHERE id = ? AND channel = ? AND expires_at > ?',
        id,
        channel,
        Date.now(),
      )
    ) {
      return { ok: true, value: false };
    }
    recordOpen(this.sql, id, source);
    return { ok: true, value: true };
  }

  // ─── Webhooks ───────────────────────────────────────────────────────────────

  async listWebhooks(): Promise<Webhook[]> {
    return this.push.webhooks.list();
  }

  async getWebhook(id: string): Promise<Webhook | null> {
    return this.push.webhooks.get(id);
  }

  /** Null when the limit is reached. */
  async createWebhook(input: WebhookInput): Promise<Webhook | null> {
    return this.push.webhooks.create(input, Date.now());
  }

  async updateWebhook(id: string, patch: WebhookPatch): Promise<Webhook | null> {
    return this.push.webhooks.update(id, patch, Date.now());
  }

  async deleteWebhook(id: string): Promise<boolean> {
    return this.push.webhooks.delete(id);
  }

  async testWebhook(id: string): Promise<{ result: WebhookSendResult; webhook: Webhook } | null> {
    const result = await this.push.testWebhook(id, Date.now());
    const webhook = this.push.webhooks.get(id);
    return result && webhook ? { result, webhook } : null;
  }

  // ─── Housekeeping ───────────────────────────────────────────────────────────

  override async alarm(): Promise<void> {
    const now = Date.now();
    try {
      await this.fireScheduled(now);
    } catch (err) {
      console.error('scheduled notifications failed', err);
    }
    try {
      await this.push.deliver(now);
    } catch (err) {
      console.error('push delivery failed', err);
    }
    // Push batches can run every second; the heavier housekeeping runs at most every PURGE_GAP_MS.
    const housekeeping = now >= this.metaNumber('next_housekeeping_at');
    this.purge(now, housekeeping);
    if (housekeeping) {
      this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('next_housekeeping_at', ?)", now + PURGE_GAP_MS);
    }
    await this.scheduleAlarm(1000);
  }

  /** Removes expired data. Public so tests can drive it deterministically. */
  purge(now: number, housekeeping = true): { expired: number } {
    return this.mutate(() => {
      const expired = this.all<{ id: string; channel: string }>(
        'SELECT id, channel FROM notifications WHERE expires_at <= ? ORDER BY expires_at LIMIT ?',
        now,
        PURGE_BATCH,
      );
      this.removeRows(expired, 'expired', now);
      if (!housekeeping) return { expired: expired.length };
      this.push.purge(now);

      const retention = Math.max(DEFAULT_TOMBSTONE_RETENTION_MS, (parseInt(this.env.MAX_TTL_SECONDS, 10) || 0) * 1000);
      const floor = this.first<{ s: number | null }>(
        'SELECT MAX(seq) AS s FROM tombstones WHERE at < ?',
        now - retention,
      )?.s;
      if (floor) {
        this.sql.exec('DELETE FROM tombstones WHERE seq <= ?', floor);
        this.sql.exec("UPDATE meta SET value = ? WHERE key = 'tombstone_floor'", floor);
      }

      this.sql.exec('DELETE FROM sessions WHERE expires_at <= ?', now);
      this.sql.exec(
        'DELETE FROM api_keys WHERE revoked_at <= ? OR (expires_at IS NOT NULL AND expires_at <= ?)',
        now - KEY_RETENTION_MS,
        now - KEY_RETENTION_MS,
      );
      this.sql.exec('DELETE FROM idempotency WHERE created_at <= ?', now - IDEMPOTENCY_TTL_MS);
      this.sql.exec(
        'DELETE FROM login_attempts WHERE locked_until <= ? AND window_start <= ?',
        now,
        now - LOGIN_WINDOW_MS,
      );
      return { expired: expired.length };
    });
  }
}
