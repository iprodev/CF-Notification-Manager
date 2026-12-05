/** Telegram Bot API helpers: message formatting, calls and error classification. */
import { sha256Hex } from '../lib/crypto';
import type { Notification } from '../types';
import type { PushOutcome } from './webpush';

const TYPE_ICON: Record<string, string> = { info: 'ℹ️', success: '✅', warning: '⚠️', error: '❌' };
const MAX_TEXT = 4000;

export type TelegramOutcome = PushOutcome | { status: 'migrated'; chatId: string };

export interface TelegramResponse {
  ok: boolean;
  result?: unknown;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** A notification as Telegram HTML: icon and bold title, the plain-text body, the link and the channel. */
export function telegramText(n: Pick<Notification, 'title' | 'bodyText' | 'type' | 'url' | 'channel'>): string {
  const head = `${TYPE_ICON[n.type] ?? ''} <b>${escapeHtml(n.title)}</b>`.trim();
  const tail = [
    n.url ? `<a href="${escapeHtml(n.url)}">${escapeHtml(n.url)}</a>` : '',
    `<i>${escapeHtml(n.channel)}</i>`,
  ]
    .filter(Boolean)
    .join('\n');
  // Leave room for the head and tail; escaping can only grow the text.
  let body = n.bodyText;
  let text = `${head}\n${escapeHtml(body)}\n\n${tail}`;
  while (text.length > MAX_TEXT && body.length > 0) {
    body = body.slice(0, Math.max(0, body.length - (text.length - MAX_TEXT) - 1));
    text = `${head}\n${escapeHtml(body)}…\n\n${tail}`;
  }
  return text;
}

/** Webhook secret derived from the bot token, so no extra secret has to be configured. */
export async function webhookSecret(botToken: string): Promise<string> {
  return (await sha256Hex(`cf-notifications-webhook:${botToken}`)).slice(0, 48);
}

export async function telegramCall(
  botToken: string,
  method: string,
  params: Record<string, unknown>,
  fetchFn: typeof fetch,
): Promise<TelegramResponse> {
  try {
    const res = await fetchFn(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    const json = (await res.json().catch(() => null)) as TelegramResponse | null;
    return json ?? { ok: false, error_code: res.status, description: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error_code: 0, description: `network: ${String(err)}` };
  }
}

/** What to do after a sendMessage call. */
export function classifyTelegram(res: TelegramResponse): TelegramOutcome {
  if (res.ok) return { status: 'sent' };
  const code = res.error_code ?? 0;
  const detail = `${code} ${res.description ?? ''}`.trim();
  if (res.parameters?.migrate_to_chat_id)
    return { status: 'migrated', chatId: String(res.parameters.migrate_to_chat_id) };
  if (code === 429) return { status: 'retry', detail, retryAfterSeconds: res.parameters?.retry_after };
  if (code === 0 || code >= 500) return { status: 'retry', detail };
  // Blocked, kicked, deactivated user or a chat that no longer exists.
  if (code === 403 || /chat not found|user is deactivated|bot was kicked/i.test(res.description ?? '')) {
    return { status: 'gone', detail };
  }
  return { status: 'failed', detail };
}

export interface BotCommand {
  command: string;
  arg: string;
}

/** Parses "/subscribe@MyBot my-shop" → { command: 'subscribe', arg: 'my-shop' }. Other bots' commands are ignored. */
export function parseCommand(text: string, botUsername: string | null): BotCommand | null {
  const match = /^\/([a-z_]{1,32})(?:@([A-Za-z0-9_]{3,64}))?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  if (match[2] && botUsername && match[2].toLowerCase() !== botUsername.toLowerCase()) return null;
  return { command: match[1]!.toLowerCase(), arg: (match[3] ?? '').trim() };
}

export const BOT_COMMANDS = [
  { command: 'subscribe', description: 'Get a channel here: /subscribe channel-name' },
  { command: 'unsubscribe', description: 'Stop a channel: /unsubscribe channel-name' },
  { command: 'list', description: 'Channels this chat receives' },
  { command: 'stop', description: 'Stop every channel in this chat' },
  { command: 'id', description: 'Show this chat id' },
];
