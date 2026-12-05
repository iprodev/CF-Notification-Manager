/**
 * Outgoing webhooks: new notifications posted to Discord, Slack or any HTTPS
 * endpoint (signed JSON).
 */
import { base64UrlEncode } from '../lib/crypto';
import { channelMatches, type Notification, type NotificationType } from '../types';
import type { PushOutcome } from './webpush';

export const WEBHOOK_KINDS = ['discord', 'slack', 'json'] as const;
export type WebhookKind = (typeof WEBHOOK_KINDS)[number];
export const MAX_WEBHOOKS = 50;
/** Consecutive rejected messages before a webhook is turned off. */
export const WEBHOOK_MAX_FAILURES = 20;
const TIMEOUT_MS = 10_000;
const USER_AGENT = 'NotificationManager-Webhook/1';

export const WEBHOOKS_SCHEMA = `
CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  url TEXT NOT NULL,
  channels TEXT NOT NULL,
  types TEXT,
  secret TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  failures INTEGER NOT NULL DEFAULT 0,
  last_success_at INTEGER,
  last_error TEXT,
  last_error_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

type Row = Record<string, SqlStorageValue>;

interface WebhookRow extends Row {
  id: string;
  name: string;
  kind: string;
  url: string;
  channels: string;
  types: string | null;
  secret: string | null;
  enabled: number;
  failures: number;
  last_success_at: number | null;
  last_error: string | null;
  last_error_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface Webhook {
  id: string;
  name: string;
  kind: WebhookKind;
  url: string;
  /** Channel names, prefixes ending in "*", or "*". */
  channels: string[];
  /** Null: every type. */
  types: NotificationType[] | null;
  /** Signing secret (json webhooks only). */
  secret: string | null;
  enabled: boolean;
  /** Consecutive failed messages; the webhook turns itself off at WEBHOOK_MAX_FAILURES. */
  failures: number;
  lastSuccessAt: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface WebhookInput {
  name: string;
  kind: WebhookKind;
  url: string;
  channels: string[];
  types: NotificationType[] | null;
  enabled: boolean;
}

export interface WebhookPatch {
  name?: string;
  url?: string;
  channels?: string[];
  types?: NotificationType[] | null;
  enabled?: boolean;
  rotateSecret?: boolean;
}

export type WebhookEvent = 'notification.created' | 'webhook.test';

function toWebhook(r: WebhookRow): Webhook {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind as WebhookKind,
    url: r.url,
    channels: JSON.parse(r.channels) as string[],
    types: r.types ? (JSON.parse(r.types) as NotificationType[]) : null,
    secret: r.secret,
    enabled: r.enabled === 1,
    failures: r.failures,
    lastSuccessAt: r.last_success_at,
    lastError: r.last_error,
    lastErrorAt: r.last_error_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function newSecret(): string {
  return 'whsec_' + base64UrlEncode(crypto.getRandomValues(new Uint8Array(24)));
}

/** Storage for webhooks. The list is small (at most MAX_WEBHOOKS), so it is kept in memory between writes. */
export class WebhookStore {
  private cache: Webhook[] | null = null;

  constructor(private readonly sql: SqlStorage) {}

  list(): Webhook[] {
    this.cache ??= this.sql.exec<WebhookRow>('SELECT * FROM webhooks ORDER BY id').toArray().map(toWebhook);
    return this.cache;
  }

  get(id: string): Webhook | null {
    return this.list().find((w) => w.id === id) ?? null;
  }

  /** Enabled webhooks that want this notification, ordered by id. */
  matching(channel: string, type: NotificationType): Webhook[] {
    return this.list().filter(
      (w) => w.enabled && channelMatches(channel, w.channels) && (w.types === null || w.types.includes(type)),
    );
  }

  create(input: WebhookInput, now: number): Webhook | null {
    if (this.list().length >= MAX_WEBHOOKS) return null;
    const id = 'wh_' + base64UrlEncode(crypto.getRandomValues(new Uint8Array(9)));
    this.sql.exec(
      `INSERT INTO webhooks (id, name, kind, url, channels, types, secret, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      input.kind,
      input.url,
      JSON.stringify(input.channels),
      input.types ? JSON.stringify(input.types) : null,
      input.kind === 'json' ? newSecret() : null,
      input.enabled ? 1 : 0,
      now,
      now,
    );
    this.cache = null;
    return this.get(id);
  }

  update(id: string, patch: WebhookPatch, now: number): Webhook | null {
    const current = this.get(id);
    if (!current) return null;
    const next = { ...current };
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.url !== undefined) next.url = patch.url;
    if (patch.channels !== undefined) next.channels = patch.channels;
    if (patch.types !== undefined) next.types = patch.types;
    if (patch.rotateSecret && current.kind === 'json') next.secret = newSecret();
    if (patch.enabled !== undefined) {
      next.enabled = patch.enabled;
      // Turning a webhook back on starts its failure count again.
      if (patch.enabled && !current.enabled) next.failures = 0;
    }
    this.sql.exec(
      `UPDATE webhooks SET name = ?, url = ?, channels = ?, types = ?, secret = ?, enabled = ?, failures = ?,
         updated_at = ? WHERE id = ?`,
      next.name,
      next.url,
      JSON.stringify(next.channels),
      next.types ? JSON.stringify(next.types) : null,
      next.secret,
      next.enabled ? 1 : 0,
      next.failures,
      now,
      id,
    );
    this.cache = null;
    return this.get(id);
  }

  delete(id: string): boolean {
    if (!this.get(id)) return false;
    this.sql.exec('DELETE FROM webhooks WHERE id = ?', id);
    this.cache = null;
    return true;
  }

  /** Records the result of a message. Returns true when the webhook was turned off. */
  recordOutcome(hook: Webhook, outcome: PushOutcome | { status: 'failed'; detail: string }, now: number): boolean {
    if (outcome.status === 'sent') {
      // Write only when something changed, so a busy webhook does not cost a write per message.
      if (hook.failures > 0 || hook.lastSuccessAt === null || now - hook.lastSuccessAt > 3_600_000) {
        this.sql.exec('UPDATE webhooks SET failures = 0, last_success_at = ? WHERE id = ?', now, hook.id);
        this.cache = null;
      }
      return false;
    }
    if (outcome.status === 'retry') return false;
    const failures = hook.failures + 1;
    const off = outcome.status === 'gone' || failures >= WEBHOOK_MAX_FAILURES;
    const detail =
      off && outcome.status !== 'gone' ? `${outcome.detail} (turned off after ${failures} failures)` : outcome.detail;
    this.sql.exec(
      'UPDATE webhooks SET failures = ?, last_error = ?, last_error_at = ?, enabled = enabled AND ? WHERE id = ?',
      failures,
      detail.slice(0, 300),
      now,
      off ? 0 : 1,
      hook.id,
    );
    this.cache = null;
    return off;
  }

  /** Remembers the result of a test message without counting it as a failure. */
  recordTest(id: string, outcome: PushOutcome, now: number): void {
    if (outcome.status === 'sent') {
      this.sql.exec('UPDATE webhooks SET last_success_at = ? WHERE id = ?', now, id);
    } else {
      this.sql.exec(
        'UPDATE webhooks SET last_error = ?, last_error_at = ? WHERE id = ?',
        outcome.detail.slice(0, 300),
        now,
        id,
      );
    }
    this.cache = null;
  }

  stats(): { total: number; enabled: number } {
    const all = this.list();
    return { total: all.length, enabled: all.filter((w) => w.enabled).length };
  }
}

// ─── URLs ─────────────────────────────────────────────────────────────────────

const DISCORD_URL =
  /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d{1,2}\/)?webhooks\/\d{5,25}\/[A-Za-z0-9_-]{20,200}\/?(?:\?[A-Za-z0-9_=&-]*)?$/;
const SLACK_URL = /^https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9/_-]{10,300}$/;

/** Returns why the URL is not acceptable for this kind of webhook, or null. */
export function webhookUrlProblem(kind: WebhookKind, raw: string, ownHost: string): string | null {
  if (raw.length > 2000) return 'must be at most 2000 characters';
  if (kind === 'discord' && !DISCORD_URL.test(raw)) {
    return 'must be a Discord webhook URL (https://discord.com/api/webhooks/…)';
  }
  if (kind === 'slack' && !SLACK_URL.test(raw)) {
    return 'must be a Slack incoming webhook URL (https://hooks.slack.com/services/…)';
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'must be an absolute https URL';
  }
  if (url.protocol !== 'https:') return 'must use https';
  if (url.username || url.password) return 'must not contain a user name or password';
  const host = url.hostname.toLowerCase();
  if (
    !host.includes('.') ||
    /^[\d.]+$/.test(host) ||
    host.startsWith('[') ||
    /(^|\.)(localhost|local|internal|invalid|test|example)$/.test(host)
  ) {
    return 'must point to a public host name';
  }
  if (url.host.toLowerCase() === ownHost.toLowerCase()) return 'must not point to this API';
  return null;
}

// ─── Messages ─────────────────────────────────────────────────────────────────

const ICON: Record<NotificationType, string> = { info: 'ℹ️', success: '✅', warning: '⚠️', error: '❌' };
const COLOR: Record<NotificationType, number> = {
  info: 0x3b82f6,
  success: 0x22c55e,
  warning: 0xf59e0b,
  error: 0xef4444,
};

function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1) + '…';
}

/** Plain text for Discord markdown: formatting characters are escaped, so a body cannot add links or pings. */
function discordEscape(text: string): string {
  return text.replace(/([\\*_~`|[\]()<>])/g, '\\$1').replace(/^([#>-])/gm, '\\$1');
}

function slackEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

type MessageSource = Pick<Notification, 'id' | 'channel' | 'title' | 'bodyText' | 'type' | 'url' | 'createdAt'> &
  Partial<Pick<Notification, 'body' | 'data' | 'updatedAt' | 'expiresAt'>>;

export function discordMessage(n: MessageSource): unknown {
  const embed: Record<string, unknown> = {
    title: clip(`${ICON[n.type]} ${n.title}`, 256),
    color: COLOR[n.type],
    timestamp: new Date(n.createdAt).toISOString(),
    footer: { text: clip(n.channel, 2048) },
  };
  const description = clip(discordEscape(n.bodyText), 4000);
  if (description) embed.description = description;
  if (n.url) embed.url = n.url;
  return { allowed_mentions: { parse: [] }, embeds: [embed] };
}

export function slackMessage(n: MessageSource): unknown {
  const blocks: unknown[] = [
    { type: 'header', text: { type: 'plain_text', text: clip(`${ICON[n.type]} ${n.title}`, 150), emoji: true } },
  ];
  if (n.bodyText.trim()) {
    blocks.push({ type: 'section', text: { type: 'plain_text', text: clip(n.bodyText, 3000), emoji: true } });
  }
  const context = [`*${slackEscape(n.channel)}*`];
  if (n.url) context.push(`<${slackEscape(n.url)}|${slackEscape(clip(n.url, 80))}>`);
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: context.join('  ·  ') }] });
  return { text: slackEscape(clip(`${ICON[n.type]} ${n.title}`, 300)), blocks, unfurl_links: false };
}

export function jsonMessage(n: MessageSource, webhookId: string, event: WebhookEvent, now: number): unknown {
  return { event, webhookId, sentAt: now, notification: n };
}

const encoder = new TextEncoder();

/** "v1=" + hex HMAC-SHA256 of "<timestamp>.<body>" with the webhook secret. */
export async function webhookSignature(secret: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${body}`)));
  return 'v1=' + [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface WebhookSendResult {
  outcome: PushOutcome;
  /** HTTP status, or 0 when no response arrived. */
  httpStatus: number;
}

export async function sendWebhook(
  hook: Pick<Webhook, 'id' | 'kind' | 'url' | 'secret'>,
  n: MessageSource,
  fetchFn: typeof fetch,
  now: number,
  event: WebhookEvent = 'notification.created',
): Promise<WebhookSendResult> {
  const payload =
    hook.kind === 'discord'
      ? discordMessage(n)
      : hook.kind === 'slack'
        ? slackMessage(n)
        : jsonMessage(n, hook.id, event, now);
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT };
  if (hook.kind === 'json') {
    const timestamp = Math.floor(now / 1000);
    headers['X-Webhook-Id'] = hook.id;
    headers['X-Webhook-Event'] = event;
    headers['X-Webhook-Timestamp'] = String(timestamp);
    if (hook.secret) headers['X-Webhook-Signature'] = await webhookSignature(hook.secret, timestamp, body);
  }
  let res: Response;
  try {
    res = await fetchFn(hook.url, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const timeout = err instanceof Error && err.name === 'TimeoutError';
    const message = timeout
      ? `no answer within ${TIMEOUT_MS / 1000} s`
      : err instanceof Error
        ? err.message
        : String(err);
    return { outcome: { status: 'retry', detail: `network: ${message.slice(0, 200)}` }, httpStatus: 0 };
  }
  const text = (await res.text().catch(() => '')).slice(0, 200).trim();
  return { outcome: classifyWebhook(hook.kind, res.status, res.headers, text), httpStatus: res.status };
}

export function classifyWebhook(kind: WebhookKind, status: number, headers: Headers, text: string): PushOutcome {
  if (status >= 200 && status < 300) return { status: 'sent' };
  const detail = `HTTP ${status}${text ? ` ${text}` : ''}`;
  if (status === 429) {
    const after = Number(headers.get('retry-after'));
    return { status: 'retry', detail, retryAfterSeconds: Number.isFinite(after) && after > 0 ? Math.ceil(after) : 60 };
  }
  if (status >= 500 || status === 408) return { status: 'retry', detail };
  // A deleted Discord or Slack webhook (or a revoked token) never comes back.
  if (status === 404 || status === 410 || (kind !== 'json' && (status === 401 || status === 403))) {
    return { status: 'gone', detail };
  }
  return { status: 'failed', detail };
}
