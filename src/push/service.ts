/**
 * Push delivery (Web Push, FCM, Telegram and webhooks) for the NotificationHub.
 *
 * Publishing a notification only adds one job row per kind (not one row per
 * subscriber). The hub's alarm then works through the subscribers in small
 * batches, so a channel with thousands of subscribers never exceeds the
 * per-invocation subrequest limit and costs few storage writes.
 */
import { getPushSettings, type PushSettings } from '../config';
import { base64UrlEncode } from '../lib/crypto';
import { principalCanRead, type Notification, type Principal, type Scope, type Visibility } from '../types';
import {
  fcmMessage,
  fetchAccessToken,
  parseServiceAccount,
  sendFcm,
  type AccessToken,
  type DevicePlatform,
  type FcmOutcome,
  type ServiceAccount,
} from './fcm';
import { Tally, type Transport } from './delivery';
import {
  DISCORD_RULES,
  RateGate,
  SLACK_RULES,
  TELEGRAM_BOT,
  TELEGRAM_BOT_RULES,
  spacing,
  telegramChatRules,
  type Rule,
} from './ratelimit';
import { classifyTelegram, telegramCall, telegramText, type TelegramOutcome } from './telegram';
import { sendWebhook, WebhookStore, type WebhookSendResult } from './webhooks';
import { generateVapidKeys, sendWebPush, type PushOutcome, type VapidKeys } from './webpush';

/** Sends per alarm run: below the free plan's 50 subrequests per invocation. */
export const PUSH_BATCH = 40;
/** Parallel sends (Workers allow 6 simultaneous connections). */
const PARALLEL = 6;
const MAX_ATTEMPTS = 5;
/** Consecutive rejected messages before a Web Push subscription is dropped. */
const MAX_FAILURES = 5;
const MAX_PAYLOAD_BYTES = 3000;
export const MAX_CHANNELS_PER_SUBSCRIPTION = 50;
export const MAX_TELEGRAM_SUBSCRIPTIONS = 10_000;
const DAY_MS = 86_400_000;

export const PUSH_SCHEMA = `
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  key_id TEXT,
  admin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_success_at INTEGER,
  failures INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS push_subscription_channels (
  channel TEXT NOT NULL,
  sub_id TEXT NOT NULL,
  PRIMARY KEY (channel, sub_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS push_channels_by_sub ON push_subscription_channels (sub_id);
CREATE TABLE IF NOT EXISTS telegram_subscriptions (
  channel TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  source TEXT NOT NULL,
  title TEXT,
  created_at INTEGER NOT NULL,
  last_error TEXT,
  PRIMARY KEY (channel, chat_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS telegram_by_chat ON telegram_subscriptions (chat_id);
CREATE TABLE IF NOT EXISTS push_jobs (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  notification_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  after TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS push_retries (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  channel TEXT NOT NULL,
  notification_id TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  next_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS push_retries_due ON push_retries (next_at);
`;

/** v4: native app devices (FCM) share the subscriptions table with browsers. */
export const DEVICE_SCHEMA = `
ALTER TABLE push_subscriptions ADD COLUMN kind TEXT NOT NULL DEFAULT 'webpush';
ALTER TABLE push_subscriptions ADD COLUMN platform TEXT;
`;

/** "webpush" jobs and retries cover every row of push_subscriptions (browsers and FCM devices). */
type Kind = 'webpush' | 'telegram' | 'webhook';
type Row = Record<string, SqlStorageValue>;

interface SubscriptionRow extends Row {
  id: string;
  kind: string;
  platform: string | null;
  /** Web Push endpoint URL, or the FCM registration token. */
  endpoint: string;
  p256dh: string;
  auth: string;
  key_id: string | null;
  admin: number;
  last_success_at: number | null;
  failures: number;
}

interface TelegramRow extends Row {
  channel: string;
  chat_id: string;
  source: string;
  title: string | null;
  created_at: number;
  last_error: string | null;
}

interface JobRow extends Row {
  id: number;
  kind: string;
  notification_id: string;
  channel: string;
  after: string;
}

interface RetryRow extends Row {
  id: number;
  kind: string;
  target: string;
  channel: string;
  notification_id: string;
  attempts: number;
}

export interface WebPushSubscribeInput {
  /** Default "webpush". For "fcm", endpoint is the registration token and p256dh/auth are empty. */
  kind?: 'webpush' | 'fcm';
  platform?: DevicePlatform | null;
  endpoint: string;
  p256dh: string;
  auth: string;
  channels: string[];
  /** The scoped key used, if any: private channels are checked against it at delivery. */
  keyId: string | null;
  admin: boolean;
}

export type WebPushSubscribeResult =
  { ok: true; id: string; channels: string[]; missing: string[] } | { ok: false; code: 'LIMIT' };

export interface TelegramSubscription {
  channel: string;
  chatId: string;
  source: 'admin' | 'bot';
  title: string | null;
  createdAt: number;
  lastError: string | null;
}

export interface PushStats {
  /** byChannel counts browsers and app devices together. */
  webPush: { enabled: boolean; subscriptions: number; byChannel: { channel: string; subscribers: number }[] };
  fcm: { enabled: boolean; devices: number; byPlatform: Record<string, number> };
  telegram: { enabled: boolean; botUsername: string | null; chats: number; subscriptions: number };
  webhooks: { total: number; enabled: number };
  pending: { jobs: number; retries: number };
}

/** Storage and sending; the hub owns the transactions and the alarm. */
export class PushService {
  /** Outgoing HTTP; tests replace it. */
  fetch: typeof fetch = (input, init) => fetch(input, init);
  readonly webhooks: WebhookStore;
  private readonly settings: PushSettings;
  private readonly serviceAccount: ServiceAccount | null;
  private fcmToken: AccessToken | null = null;
  private fcmTokenPending: Promise<AccessToken> | null = null;
  private vapidCache: VapidKeys | null = null;
  private readonly authCache = new Map<string, { value: string; until: number }>();
  /** Telegram and webhook send rates. */
  readonly gate = new RateGate();

  constructor(
    private readonly sql: SqlStorage,
    env: Env,
    private readonly meta: { get(key: string): string | null; set(key: string, value: string): void },
    private readonly channelVisibility: (names: string[]) => Map<string, Visibility>,
  ) {
    this.settings = getPushSettings(env);
    this.serviceAccount = parseServiceAccount(this.settings.fcmServiceAccount);
    this.webhooks = new WebhookStore(sql);
  }

  private all<T extends Row>(query: string, ...params: unknown[]): T[] {
    return this.sql.exec<T>(query, ...params).toArray();
  }

  private first<T extends Row>(query: string, ...params: unknown[]): T | null {
    return this.all<T>(query, ...params)[0] ?? null;
  }

  get fcmEnabled(): boolean {
    return this.serviceAccount !== null;
  }

  get telegramEnabled(): boolean {
    return this.settings.telegramBotToken.length > 0;
  }

  // ─── VAPID ──────────────────────────────────────────────────────────────────

  /** The VAPID key pair, created on first use and kept in storage. */
  async vapid(): Promise<VapidKeys> {
    if (this.vapidCache) return this.vapidCache;
    const stored = this.meta.get('vapid');
    if (stored) return (this.vapidCache = JSON.parse(stored) as VapidKeys);
    const keys = await generateVapidKeys();
    // Another request may have created keys while this one awaited.
    const raced = this.meta.get('vapid');
    if (raced) return (this.vapidCache = JSON.parse(raced) as VapidKeys);
    this.meta.set('vapid', JSON.stringify(keys));
    return (this.vapidCache = keys);
  }

  /** Remembers the deployment origin, used as the VAPID subject when PUSH_CONTACT is not set. */
  rememberOrigin(origin: string): void {
    if (/^https?:\/\//.test(origin) && this.meta.get('origin') !== origin) this.meta.set('origin', origin);
  }

  private subject(): string {
    return this.settings.contact || this.meta.get('origin') || 'mailto:admin@example.invalid';
  }

  // ─── Web Push subscriptions ─────────────────────────────────────────────────

  subscribeWebPush(input: WebPushSubscribeInput, now: number): WebPushSubscribeResult {
    const existing = this.first<{ id: string }>('SELECT id FROM push_subscriptions WHERE endpoint = ?', input.endpoint);
    if (!existing) {
      const count = this.first<{ n: number }>('SELECT COUNT(*) AS n FROM push_subscriptions')?.n ?? 0;
      if (count >= this.settings.maxSubscriptions) return { ok: false, code: 'LIMIT' };
    }
    const id = existing?.id ?? `ps_${base64UrlEncode(crypto.getRandomValues(new Uint8Array(12)))}`;
    this.sql.exec(
      `INSERT INTO push_subscriptions (id, kind, platform, endpoint, p256dh, auth, key_id, admin, created_at, failures)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT (endpoint) DO UPDATE SET kind = excluded.kind, platform = excluded.platform,
         p256dh = excluded.p256dh, auth = excluded.auth, key_id = excluded.key_id, admin = excluded.admin, failures = 0`,
      id,
      input.kind ?? 'webpush',
      input.platform ?? null,
      input.endpoint,
      input.p256dh,
      input.auth,
      input.keyId,
      input.admin ? 1 : 0,
      now,
    );
    const channels = [...new Set(input.channels)].sort();
    this.sql.exec('DELETE FROM push_subscription_channels WHERE sub_id = ?', id);
    for (const channel of channels) {
      this.sql.exec('INSERT INTO push_subscription_channels (channel, sub_id) VALUES (?, ?)', channel, id);
    }
    const sub = this.first<SubscriptionRow>('SELECT * FROM push_subscriptions WHERE id = ?', id)!;
    const visibility = this.channelVisibility(channels);
    const keys = new Map<string, Principal | null>();
    const missing = channels.filter(
      (ch) => !visibility.has(ch) || !this.canReceive(sub, ch, visibility.get(ch)!, keys, now),
    );
    return { ok: true, id, channels, missing };
  }

  unsubscribeWebPush(endpoint: string): boolean {
    const sub = this.first<{ id: string }>('SELECT id FROM push_subscriptions WHERE endpoint = ?', endpoint);
    if (!sub) return false;
    this.deleteSubscription(sub.id);
    return true;
  }

  private deleteSubscription(id: string): void {
    this.sql.exec('DELETE FROM push_subscription_channels WHERE sub_id = ?', id);
    this.sql.exec('DELETE FROM push_subscriptions WHERE id = ?', id);
  }

  /** Can this subscription receive a notification of this channel? */
  private canReceive(
    sub: SubscriptionRow,
    channel: string,
    visibility: Visibility,
    keys: Map<string, Principal | null>,
    now: number,
  ): boolean {
    if (visibility === 'public' || sub.admin === 1) return true;
    if (!sub.key_id) return false;
    if (!keys.has(sub.key_id)) {
      const key = this.first<{
        scopes: string;
        channels: string;
        expires_at: number | null;
        revoked_at: number | null;
      }>('SELECT scopes, channels, expires_at, revoked_at FROM api_keys WHERE id = ?', sub.key_id);
      const valid = key && key.revoked_at === null && (key.expires_at === null || key.expires_at > now);
      keys.set(
        sub.key_id,
        valid
          ? {
              kind: 'key',
              keyId: sub.key_id,
              name: '',
              scopes: JSON.parse(key.scopes) as Scope[],
              channels: JSON.parse(key.channels) as string[],
              expiresAt: key.expires_at,
              tokenHash: '',
            }
          : null,
      );
    }
    return principalCanRead(keys.get(sub.key_id) ?? null, channel, 'private');
  }

  // ─── Telegram subscriptions ─────────────────────────────────────────────────

  addTelegram(
    channel: string,
    chatId: string,
    source: 'admin' | 'bot',
    title: string | null,
    now: number,
  ): 'added' | 'exists' | 'limit' {
    if (this.first('SELECT 1 AS x FROM telegram_subscriptions WHERE channel = ? AND chat_id = ?', channel, chatId)) {
      // An owner link wins over a bot subscription (bot subscriptions are removed when the chat blocks the bot).
      if (source === 'admin') {
        this.sql.exec(
          "UPDATE telegram_subscriptions SET source = 'admin', title = COALESCE(?, title) WHERE channel = ? AND chat_id = ?",
          title,
          channel,
          chatId,
        );
      }
      return 'exists';
    }
    const total = this.first<{ n: number }>('SELECT COUNT(*) AS n FROM telegram_subscriptions')?.n ?? 0;
    const perChat =
      this.first<{ n: number }>('SELECT COUNT(*) AS n FROM telegram_subscriptions WHERE chat_id = ?', chatId)?.n ?? 0;
    if (total >= MAX_TELEGRAM_SUBSCRIPTIONS || perChat >= MAX_CHANNELS_PER_SUBSCRIPTION) return 'limit';
    this.sql.exec(
      'INSERT INTO telegram_subscriptions (channel, chat_id, source, title, created_at) VALUES (?, ?, ?, ?, ?)',
      channel,
      chatId,
      source,
      title,
      now,
    );
    return 'added';
  }

  removeTelegram(channel: string, chatId: string): boolean {
    const had = this.first(
      'SELECT 1 AS x FROM telegram_subscriptions WHERE channel = ? AND chat_id = ?',
      channel,
      chatId,
    );
    this.sql.exec('DELETE FROM telegram_subscriptions WHERE channel = ? AND chat_id = ?', channel, chatId);
    return had !== null;
  }

  /** Removes every subscription of a chat; returns how many. */
  removeTelegramChat(chatId: string): number {
    const n =
      this.first<{ n: number }>('SELECT COUNT(*) AS n FROM telegram_subscriptions WHERE chat_id = ?', chatId)?.n ?? 0;
    this.sql.exec('DELETE FROM telegram_subscriptions WHERE chat_id = ?', chatId);
    return n;
  }

  listTelegram(chatId?: string): TelegramSubscription[] {
    const rows = chatId
      ? this.all<TelegramRow>('SELECT * FROM telegram_subscriptions WHERE chat_id = ? ORDER BY channel', chatId)
      : this.all<TelegramRow>('SELECT * FROM telegram_subscriptions ORDER BY channel, chat_id');
    return rows.map((r) => ({
      channel: r.channel,
      chatId: r.chat_id,
      source: r.source === 'admin' ? 'admin' : 'bot',
      title: r.title,
      createdAt: r.created_at,
      lastError: r.last_error,
    }));
  }

  /** Drops subscriptions of a deleted channel. */
  forgetChannel(channel: string): void {
    const subs = this.all<{ sub_id: string }>(
      'SELECT sub_id FROM push_subscription_channels WHERE channel = ?',
      channel,
    );
    this.sql.exec('DELETE FROM push_subscription_channels WHERE channel = ?', channel);
    for (const { sub_id } of subs) {
      if (!this.first('SELECT 1 AS x FROM push_subscription_channels WHERE sub_id = ? LIMIT 1', sub_id)) {
        this.sql.exec('DELETE FROM push_subscriptions WHERE id = ?', sub_id);
      }
    }
    this.sql.exec('DELETE FROM telegram_subscriptions WHERE channel = ?', channel);
  }

  stats(): PushStats {
    const count = (q: string) => this.first<{ n: number }>(q)?.n ?? 0;
    return {
      fcm: {
        enabled: this.fcmEnabled,
        devices: count("SELECT COUNT(*) AS n FROM push_subscriptions WHERE kind = 'fcm'"),
        byPlatform: Object.fromEntries(
          this.all<{ platform: string; n: number }>(
            "SELECT COALESCE(platform, 'unknown') AS platform, COUNT(*) AS n FROM push_subscriptions WHERE kind = 'fcm' GROUP BY platform",
          ).map((r) => [r.platform, r.n]),
        ),
      },
      webPush: {
        enabled: true,
        subscriptions: count("SELECT COUNT(*) AS n FROM push_subscriptions WHERE kind = 'webpush'"),
        byChannel: this.all<{ channel: string; subscribers: number }>(
          'SELECT channel, COUNT(*) AS subscribers FROM push_subscription_channels GROUP BY channel ORDER BY channel',
        ),
      },
      telegram: {
        enabled: this.telegramEnabled,
        botUsername: this.meta.get('telegram_bot'),
        chats: count('SELECT COUNT(DISTINCT chat_id) AS n FROM telegram_subscriptions'),
        subscriptions: count('SELECT COUNT(*) AS n FROM telegram_subscriptions'),
      },
      webhooks: this.webhooks.stats(),
      pending: {
        jobs: count('SELECT COUNT(*) AS n FROM push_jobs'),
        retries: count('SELECT COUNT(*) AS n FROM push_retries'),
      },
    };
  }

  // ─── Jobs ───────────────────────────────────────────────────────────────────

  /** Called inside the publish transaction. Returns true when something was queued. */
  enqueue(notifications: Pick<Notification, 'id' | 'channel' | 'type'>[], now: number): boolean {
    let queued = false;
    for (const n of notifications) {
      if (this.first('SELECT 1 AS x FROM push_subscription_channels WHERE channel = ? LIMIT 1', n.channel)) {
        this.addJob('webpush', n, now);
        queued = true;
      }
      if (
        this.telegramEnabled &&
        this.first('SELECT 1 AS x FROM telegram_subscriptions WHERE channel = ? LIMIT 1', n.channel)
      ) {
        this.addJob('telegram', n, now);
        queued = true;
      }
      if (this.webhooks.matching(n.channel, n.type).length > 0) {
        this.addJob('webhook', n, now);
        queued = true;
      }
    }
    return queued;
  }

  private addJob(kind: Kind, n: Pick<Notification, 'id' | 'channel'>, now: number): void {
    this.sql.exec(
      'INSERT INTO push_jobs (kind, notification_id, channel, created_at) VALUES (?, ?, ?, ?)',
      kind,
      n.id,
      n.channel,
      now,
    );
  }

  /** When the alarm should run next for push work (null: nothing pending). */
  nextDueAt(now: number): number | null {
    if (this.first("SELECT 1 AS x FROM push_jobs WHERE kind != 'telegram' LIMIT 1")) return now;
    // Telegram work waits while the bot is at its limit or paused by Telegram.
    const telegramFrom = this.gate.availableAt(TELEGRAM_BOT, TELEGRAM_BOT_RULES, now);
    let due: number | null = this.first("SELECT 1 AS x FROM push_jobs WHERE kind = 'telegram' LIMIT 1")
      ? telegramFrom
      : null;
    const other = this.first<{ t: number | null }>(
      "SELECT MIN(next_at) AS t FROM push_retries WHERE kind != 'telegram'",
    )?.t;
    const telegram = this.first<{ t: number | null }>(
      "SELECT MIN(next_at) AS t FROM push_retries WHERE kind = 'telegram'",
    )?.t;
    for (const t of [other, telegram === null || telegram === undefined ? null : Math.max(telegram, telegramFrom)]) {
      if (t !== null && t !== undefined) due = Math.min(due ?? Infinity, t);
    }
    return due;
  }

  /** Telegram messages the bot may still send in this second. */
  private telegramRoom(now: number): number {
    return this.telegramEnabled ? this.gate.capacity(TELEGRAM_BOT, TELEGRAM_BOT_RULES[0]!, now) : 0;
  }

  // ─── Delivery ───────────────────────────────────────────────────────────────

  /** Sends up to PUSH_BATCH messages: due retries first, then queued jobs in order. */
  async deliver(now = Date.now()): Promise<{ sent: number; attempted: number }> {
    let budget = PUSH_BATCH;
    const counters = { sent: 0, attempted: 0 };
    const keys = new Map<string, Principal | null>();
    const tally = new Tally();
    this.gate.prune(now);

    // Telegram messages are taken only as far as the bot's rate allows, so they wait in storage, not in a loop.
    const retries = this.all<RetryRow>(
      "SELECT * FROM push_retries WHERE next_at <= ? AND kind != 'telegram' ORDER BY next_at LIMIT ?",
      now,
      budget,
    );
    const telegramRetries = Math.min(budget - retries.length, this.telegramRoom(now));
    if (telegramRetries > 0) {
      retries.push(
        ...this.all<RetryRow>(
          "SELECT * FROM push_retries WHERE next_at <= ? AND kind = 'telegram' ORDER BY next_at LIMIT ?",
          now,
          telegramRetries,
        ),
      );
    }
    for (const r of retries) this.sql.exec('DELETE FROM push_retries WHERE id = ?', r.id);
    budget -= retries.length;
    await this.parallel(retries, async (r) => {
      const n = this.notification(r.notification_id, now);
      if (!n) return;
      const visibility = this.channelVisibility([r.channel]).get(r.channel);
      if (!visibility) return;
      await this.sendOne(r.kind as Kind, r.target, n, visibility, r.attempts, keys, now, counters, tally, true);
    });

    while (budget > 0) {
      const telegramRoom = this.telegramRoom(now);
      const job = this.first<JobRow>(
        "SELECT * FROM push_jobs WHERE kind != 'telegram' OR ? ORDER BY id LIMIT 1",
        telegramRoom > 0 ? 1 : 0,
      );
      if (!job) break;
      const limit = job.kind === 'telegram' ? Math.min(budget, telegramRoom) : budget;
      const n = this.notification(job.notification_id, now);
      const visibility = this.channelVisibility([job.channel]).get(job.channel);
      const targets = n && visibility ? this.targets(job.kind as Kind, n, job.after, limit) : [];
      if (targets.length < limit) {
        this.sql.exec('DELETE FROM push_jobs WHERE id = ?', job.id);
      } else {
        this.sql.exec('UPDATE push_jobs SET after = ? WHERE id = ?', targets[targets.length - 1], job.id);
      }
      if (targets.length === 0) continue;
      budget -= targets.length;
      await this.parallel(targets, (target) =>
        this.sendOne(job.kind as Kind, target, n!, visibility!, 0, keys, now, counters, tally),
      );
    }
    tally.flush(this.sql);
    return counters;
  }

  private targets(kind: Kind, n: Notification, after: string, limit: number): string[] {
    if (kind === 'webhook') {
      return this.webhooks
        .matching(n.channel, n.type)
        .map((w) => w.id)
        .filter((id) => id > after)
        .slice(0, limit);
    }
    const q =
      kind === 'webpush'
        ? 'SELECT sub_id AS t FROM push_subscription_channels WHERE channel = ? AND sub_id > ? ORDER BY sub_id LIMIT ?'
        : 'SELECT chat_id AS t FROM telegram_subscriptions WHERE channel = ? AND chat_id > ? ORDER BY chat_id LIMIT ?';
    return this.all<{ t: string }>(q, n.channel, after, limit).map((r) => r.t);
  }

  private notification(id: string, now: number): Notification | null {
    const r = this.first<Row>('SELECT * FROM notifications WHERE id = ? AND expires_at > ?', id, now);
    if (!r) return null;
    const n: Notification = {
      id: r.id as string,
      channel: r.channel as string,
      title: r.title as string,
      body: r.body as string,
      bodyText: r.body_text as string,
      type: r.type as Notification['type'],
      createdAt: r.created_at as number,
      updatedAt: r.updated_at as number,
      expiresAt: r.expires_at as number,
    };
    if (r.url !== null) n.url = r.url as string;
    if (r.data !== null) n.data = JSON.parse(r.data as string) as Notification['data'];
    return n;
  }

  private async parallel<T>(items: T[], fn: (item: T) => Promise<void>): Promise<void> {
    for (let i = 0; i < items.length; i += PARALLEL) {
      await Promise.all(items.slice(i, i + PARALLEL).map((item) => fn(item).catch(() => {})));
    }
  }

  private async sendOne(
    kind: Kind,
    target: string,
    n: Notification,
    visibility: Visibility,
    attempts: number,
    keys: Map<string, Principal | null>,
    now: number,
    counters: { sent: number; attempted: number },
    tally: Tally,
    retry = false,
  ): Promise<void> {
    let outcome: PushOutcome | TelegramOutcome;
    let transport: Transport;
    if (kind === 'webhook') {
      const hook = this.webhooks.get(target);
      if (!hook || !this.webhooks.matching(n.channel, n.type).some((w) => w.id === target)) return;
      const rateKey = `wh:${hook.id}`;
      const rules: Rule[] = hook.kind === 'discord' ? DISCORD_RULES : hook.kind === 'slack' ? SLACK_RULES : [];
      if (this.waitForTurn(kind, target, n, attempts, [[rateKey, rules]], now, retry)) return;
      counters.attempted++;
      transport = 'webhook';
      const sent = (await sendWebhook(hook, n, this.fetch, now)).outcome;
      if (this.rateLimited(kind, target, n, attempts, sent, [rateKey], now)) return;
      // A deleted webhook turns itself off; for the report it is a failed message.
      outcome = sent.status === 'gone' ? { status: 'failed', detail: sent.detail } : sent;
      const gaveUp = sent.status === 'retry' && attempts + 1 >= MAX_ATTEMPTS;
      this.webhooks.recordOutcome(hook, gaveUp ? { status: 'failed', detail: sent.detail } : sent, now);
    } else if (kind === 'webpush') {
      const sub = this.first<SubscriptionRow>('SELECT * FROM push_subscriptions WHERE id = ?', target);
      if (
        !sub ||
        !this.subscribed('webpush', target, n.channel) ||
        !this.canReceive(sub, n.channel, visibility, keys, now)
      ) {
        return;
      }
      transport = sub.kind === 'fcm' ? 'fcm' : 'webpush';
      if (sub.kind === 'fcm') {
        if (!this.serviceAccount) return; // FCM was turned off; keep the device for later
        counters.attempted++;
        const fcm = await this.sendToDevice(sub, n, now);
        if (fcm.status === 'auth') {
          // The access token was rejected: get a new one and try again in the next batch.
          this.fcmToken = null;
          this.meta.set('fcm_token', '');
          if (attempts + 1 < MAX_ATTEMPTS) this.addRetry(kind, target, n, attempts + 1, now);
          else tally.add(n.id, transport, 'failed');
          return;
        } else {
          outcome = fcm;
        }
      } else {
        counters.attempted++;
        outcome = await sendWebPush(sub, webPushPayload(n), {
          vapid: await this.vapid(),
          subject: this.subject(),
          ttlSeconds: (n.expiresAt - now) / 1000,
          urgency: n.type === 'error' || n.type === 'warning' ? 'high' : 'normal',
          fetch: this.fetch,
          authCache: this.authCache,
        });
      }
      this.afterWebPush(sub, outcome, now);
    } else {
      const row = this.first<TelegramRow>(
        'SELECT * FROM telegram_subscriptions WHERE channel = ? AND chat_id = ?',
        n.channel,
        target,
      );
      // Chats that subscribed through the bot only ever get public channels.
      if (!row || !this.telegramEnabled || (visibility === 'private' && row.source !== 'admin')) return;
      const chatKey = `tg:${target}`;
      const gates: [string, Rule[]][] = [
        [TELEGRAM_BOT, TELEGRAM_BOT_RULES],
        [chatKey, telegramChatRules(target)],
      ];
      if (this.waitForTurn(kind, target, n, attempts, gates, now, retry)) return;
      counters.attempted++;
      transport = 'telegram';
      const res = await telegramCall(
        this.settings.telegramBotToken,
        'sendMessage',
        { chat_id: target, text: telegramText(n), parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
        this.fetch,
      );
      outcome = classifyTelegram(res);
      // Flood control: Telegram asks the bot to stop sending for a while.
      if (this.rateLimited(kind, target, n, attempts, outcome, [TELEGRAM_BOT, chatKey], now)) return;
      this.afterTelegram(row, outcome);
    }

    if (outcome.status === 'sent') {
      counters.sent++;
      tally.add(n.id, transport, 'sent');
    } else if (outcome.status === 'retry') {
      if (attempts + 1 < MAX_ATTEMPTS) {
        const backoff = Math.max(outcome.retryAfterSeconds ?? 0, 30 * 2 ** attempts) * 1000;
        this.addRetry(kind, target, n, attempts + 1, now + backoff);
      } else {
        tally.add(n.id, transport, 'failed');
      }
    } else if (outcome.status === 'migrated') {
      this.addRetry(kind, outcome.chatId, n, attempts + 1, now);
    } else if (outcome.status === 'gone' && kind === 'webpush') {
      tally.add(n.id, transport, 'removed');
    } else {
      tally.add(n.id, transport, 'failed');
    }
  }

  /**
   * Holds a message back when a rate limit would be exceeded: it waits in the retry queue for its turn
   * (without using up an attempt). Otherwise counts it against every limit and returns false.
   */
  private waitForTurn(
    kind: Kind,
    target: string,
    n: Notification,
    attempts: number,
    gates: [string, Rule[]][],
    now: number,
    alreadyWaiting: boolean,
  ): boolean {
    let at = now;
    for (const [key, rules] of gates) at = Math.max(at, this.gate.availableAt(key, rules, now));
    if (at > now) {
      const [key, rules] = gates[gates.length - 1]!;
      const gap = rules.length ? spacing(rules) : 1000;
      this.addRetry(kind, target, n, attempts, this.gate.queue(key, at, gap, alreadyWaiting));
      return true;
    }
    for (const [key] of gates) this.gate.record(key, now);
    return false;
  }

  /** A 429 with Retry-After: pause the keys and send again then, without using up an attempt. */
  private rateLimited(
    kind: Kind,
    target: string,
    n: Notification,
    attempts: number,
    outcome: PushOutcome | TelegramOutcome,
    keys: string[],
    now: number,
  ): boolean {
    if (outcome.status !== 'retry' || outcome.retryAfterSeconds === undefined) return false;
    const until = now + Math.max(1, outcome.retryAfterSeconds) * 1000;
    for (const key of keys) this.gate.pause(key, until);
    this.addRetry(kind, target, n, attempts, until);
    return true;
  }

  /** Sends a sample message to a webhook now; the result is remembered but not counted as a failure. */
  async testWebhook(id: string, now: number): Promise<WebhookSendResult | null> {
    const hook = this.webhooks.get(id);
    if (!hook) return null;
    const sample = {
      id: crypto.randomUUID(),
      channel: hook.channels.find((c) => !c.includes('*')) ?? 'test',
      title: 'Test notification',
      body: '<p>Your webhook works.</p>',
      bodyText: 'Your webhook works.',
      type: 'success' as const,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 3_600_000,
    };
    const result = await sendWebhook(hook, sample, this.fetch, now, 'webhook.test');
    this.webhooks.recordTest(id, result.outcome, now);
    return result;
  }

  private async sendToDevice(sub: SubscriptionRow, n: Notification, now: number): Promise<FcmOutcome> {
    const sa = this.serviceAccount!;
    let token: string;
    try {
      token = await this.fcmAccessToken(sa, now);
    } catch (err) {
      return { status: 'retry', detail: String(err) };
    }
    const platform = (sub.platform ?? 'android') as DevicePlatform;
    return sendFcm(sa.project_id, token, fcmMessage(sub.endpoint, platform, n, now), this.fetch);
  }

  /** OAuth access token for FCM, shared by parallel sends and kept in storage until it expires. */
  private async fcmAccessToken(sa: ServiceAccount, now: number): Promise<string> {
    if (!this.fcmToken) {
      const stored = this.meta.get('fcm_token');
      if (stored) this.fcmToken = JSON.parse(stored) as AccessToken;
    }
    const t = this.fcmToken;
    if (t && t.email === sa.client_email && t.expiresAt > now + 120_000) return t.token;
    this.fcmTokenPending ??= fetchAccessToken(sa, this.fetch, now).finally(() => {
      this.fcmTokenPending = null;
    });
    const fresh = await this.fcmTokenPending;
    this.fcmToken = fresh;
    this.meta.set('fcm_token', JSON.stringify(fresh));
    return fresh.token;
  }

  private subscribed(kind: Kind, target: string, channel: string): boolean {
    return kind === 'webpush'
      ? this.first(
          'SELECT 1 AS x FROM push_subscription_channels WHERE channel = ? AND sub_id = ?',
          channel,
          target,
        ) !== null
      : true;
  }

  private addRetry(kind: Kind, target: string, n: Notification, attempts: number, nextAt: number): void {
    this.sql.exec(
      'INSERT INTO push_retries (kind, target, channel, notification_id, attempts, next_at) VALUES (?, ?, ?, ?, ?, ?)',
      kind,
      target,
      n.channel,
      n.id,
      attempts,
      nextAt,
    );
  }

  private afterWebPush(sub: SubscriptionRow, outcome: PushOutcome, now: number): void {
    if (outcome.status === 'sent') {
      // Only write when something changed, so a large fan-out does not cost one write per subscriber.
      if (sub.failures > 0 || sub.last_success_at === null || now - sub.last_success_at > DAY_MS) {
        this.sql.exec('UPDATE push_subscriptions SET failures = 0, last_success_at = ? WHERE id = ?', now, sub.id);
      }
    } else if (outcome.status === 'gone' || (outcome.status === 'failed' && sub.failures + 1 >= MAX_FAILURES)) {
      this.deleteSubscription(sub.id);
    } else if (outcome.status === 'failed') {
      this.sql.exec('UPDATE push_subscriptions SET failures = failures + 1 WHERE id = ?', sub.id);
    }
  }

  private afterTelegram(row: TelegramRow, outcome: TelegramOutcome): void {
    if (outcome.status === 'sent') {
      if (row.last_error !== null) {
        this.sql.exec('UPDATE telegram_subscriptions SET last_error = NULL WHERE chat_id = ?', row.chat_id);
      }
    } else if (outcome.status === 'migrated') {
      // A group became a supergroup: keep its subscriptions under the new id.
      this.sql.exec(
        'UPDATE OR REPLACE telegram_subscriptions SET chat_id = ? WHERE chat_id = ?',
        outcome.chatId,
        row.chat_id,
      );
    } else if (outcome.status === 'gone' && row.source === 'bot') {
      this.sql.exec("DELETE FROM telegram_subscriptions WHERE chat_id = ? AND source = 'bot'", row.chat_id);
      this.setTelegramError(row.chat_id, outcome.detail);
    } else if (outcome.status === 'gone' || outcome.status === 'failed') {
      this.setTelegramError(row.chat_id, outcome.detail);
    }
  }

  private setTelegramError(chatId: string, detail: string): void {
    this.sql.exec('UPDATE telegram_subscriptions SET last_error = ? WHERE chat_id = ?', detail.slice(0, 300), chatId);
  }

  /** Removes stale retries and jobs (their notifications expired long ago). */
  purge(now: number): void {
    this.sql.exec('DELETE FROM push_retries WHERE next_at < ?', now - DAY_MS);
    this.sql.exec('DELETE FROM push_jobs WHERE created_at < ?', now - 7 * DAY_MS);
  }
}

/** The JSON a service worker receives; kept well under the 4 KB record limit. */
export function webPushPayload(n: Notification): Uint8Array {
  const encoder = new TextEncoder();
  const base = { id: n.id, channel: n.channel, title: n.title, type: n.type, url: n.url, createdAt: n.createdAt };
  let body = n.bodyText.slice(0, 1500);
  let bytes = encoder.encode(JSON.stringify({ ...base, body }));
  while (bytes.length > MAX_PAYLOAD_BYTES && body.length > 0) {
    body = body.slice(0, Math.floor(body.length * 0.8));
    bytes = encoder.encode(JSON.stringify({ ...base, body: body + '…' }));
  }
  return bytes;
}
