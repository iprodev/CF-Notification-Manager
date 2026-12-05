import { Hono } from 'hono';
import { z } from 'zod';
import { hub, type AppContext, type AppEnv } from '../context';
import { assertScope, requireAuth } from '../lib/auth';
import { safeEqual } from '../lib/crypto';
import { ApiError, ok, readJson, validationError } from '../lib/http';
import { CHANNEL_REGEX, channelName } from '../lib/schemas';
import { BOT_COMMANDS, escapeHtml, parseCommand, telegramCall, webhookSecret } from '../push/telegram';
import { parseChannel } from './channels';

export const telegramRoutes = new Hono<AppEnv>();

const CHAT_ID = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;

const linkSchema = z.strictObject({
  channel: channelName,
  chatId: z.union([z.string().regex(CHAT_ID, 'must be a numeric chat id or @channelusername'), z.number().int()]),
});

function botToken(c: AppContext): string {
  const token = c.get('cfg').push.telegramBotToken;
  if (!token) {
    throw new ApiError(503, 'NOT_CONFIGURED', 'Telegram is not configured: set the TELEGRAM_BOT_TOKEN secret');
  }
  return token;
}

const outbound: typeof fetch = (input, init) => fetch(input, init);

telegramRoutes.get('/telegram', requireAuth('admin'), async (c) => {
  const token = c.get('cfg').push.telegramBotToken;
  const h = hub(c.env);
  const [botUsername, subscriptions] = await Promise.all([h.telegramBot(), h.listTelegram()]);
  return ok(c, { enabled: token.length > 0, botUsername: token ? botUsername : null, subscriptions });
});

/** Connects the bot: sets the webhook (with a secret derived from the token) and the command menu. */
telegramRoutes.post('/telegram/setup', requireAuth('admin'), async (c) => {
  const token = botToken(c);
  const me = await telegramCall(token, 'getMe', {}, outbound);
  if (!me.ok) {
    throw new ApiError(
      400,
      'INVALID_BODY',
      `Telegram rejected TELEGRAM_BOT_TOKEN: ${me.description ?? 'unknown error'}`,
    );
  }
  const username = String((me.result as { username?: string }).username ?? '');
  const webhookUrl = `${new URL(c.req.url).origin}/telegram/webhook`;
  const hook = await telegramCall(
    token,
    'setWebhook',
    {
      url: webhookUrl,
      secret_token: await webhookSecret(token),
      allowed_updates: ['message', 'channel_post'],
      drop_pending_updates: true,
      max_connections: 10,
    },
    outbound,
  );
  if (!hook.ok)
    throw new ApiError(502, 'UNAVAILABLE', `Telegram setWebhook failed: ${hook.description ?? 'unknown error'}`);
  await telegramCall(token, 'setMyCommands', { commands: BOT_COMMANDS }, outbound);
  await hub(c.env).setTelegramBot(username);
  return ok(c, { botUsername: username, webhookUrl, link: `https://t.me/${username}` });
});

/** Sends a channel to a chat (a group, a channel or a person who has started the bot). */
telegramRoutes.post('/telegram/subscriptions', requireAuth('manage'), async (c) => {
  const token = botToken(c);
  const parsed = linkSchema.safeParse(await readJson(c));
  if (!parsed.success) throw validationError(parsed.error);
  const { channel } = parsed.data;
  assertScope(c.get('principal'), 'manage', channel);

  // getChat checks that the bot can reach the chat and turns @username into a numeric id.
  const chat = await telegramCall(token, 'getChat', { chat_id: String(parsed.data.chatId) }, outbound);
  if (!chat.ok) {
    throw new ApiError(
      400,
      'INVALID_BODY',
      `The bot cannot reach this chat (${chat.description ?? 'unknown error'}). Add the bot to the group or channel, or start a chat with it, then try again.`,
    );
  }
  const info = chat.result as { id: number; title?: string; username?: string; first_name?: string };
  const chatId = String(info.id);
  const title = info.title ?? info.username ?? info.first_name ?? null;
  const result = await hub(c.env).linkTelegram(channel, chatId, title);
  if (result === 'limit') throw new ApiError(400, 'INVALID_BODY', 'Too many Telegram subscriptions');
  return ok(c, { channel, chatId, title, created: result === 'added' }, result === 'added' ? 201 : 200);
});

telegramRoutes.delete('/telegram/subscriptions/:channel/:chatId', requireAuth('manage'), async (c) => {
  const channel = parseChannel(c.req.param('channel'));
  assertScope(c.get('principal'), 'manage', channel);
  const chatId = c.req.param('chatId');
  if (!/^-?\d{1,20}$/.test(chatId)) throw new ApiError(404, 'NOT_FOUND', 'Subscription not found');
  if (!(await hub(c.env).unlinkTelegram(channel, chatId)))
    throw new ApiError(404, 'NOT_FOUND', 'Subscription not found');
  return ok(c, { deleted: true });
});

// ─── Bot webhook ──────────────────────────────────────────────────────────────

interface TelegramMessage {
  text?: string;
  chat: { id: number; type: string; title?: string; username?: string; first_name?: string };
  from?: { id: number };
}

function reply(c: AppContext, chatId: number, text: string) {
  // Answering in the webhook response saves a request to the Bot API.
  return c.json({ method: 'sendMessage', chat_id: chatId, text, parse_mode: 'HTML' });
}

const HELP =
  'I forward notifications to this chat.\n\n' +
  '/subscribe <code>channel</code> — receive a channel here\n' +
  '/unsubscribe <code>channel</code> — stop a channel\n' +
  '/list — channels this chat receives\n' +
  '/stop — stop everything\n' +
  '/id — show this chat id';

telegramRoutes.post('/telegram/webhook', async (c) => {
  const token = c.get('cfg').push.telegramBotToken;
  const secret = c.req.header('x-telegram-bot-api-secret-token') ?? '';
  if (!token || !(await safeEqual(secret, await webhookSecret(token)))) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Invalid webhook secret');
  }
  const update = (await readJson(c)) as { message?: TelegramMessage; channel_post?: TelegramMessage };
  const msg = update.message ?? update.channel_post;
  if (!msg?.text || !msg.chat) return c.json({});

  const h = hub(c.env);
  const cmd = parseCommand(msg.text, await h.telegramBot());
  if (!cmd) return c.json({});
  const chatId = String(msg.chat.id);
  const title = msg.chat.title ?? msg.chat.username ?? msg.chat.first_name ?? null;

  // In groups only administrators may change what the chat receives.
  const changes =
    ['start', 'subscribe', 'unsubscribe', 'stop'].includes(cmd.command) && (cmd.command !== 'start' || cmd.arg);
  if (changes && (msg.chat.type === 'group' || msg.chat.type === 'supergroup') && msg.from) {
    const member = await telegramCall(token, 'getChatMember', { chat_id: msg.chat.id, user_id: msg.from.id }, outbound);
    const status = (member.result as { status?: string } | undefined)?.status;
    if (status !== 'creator' && status !== 'administrator') {
      return reply(c, msg.chat.id, 'Only group administrators can change subscriptions.');
    }
  }

  switch (cmd.command) {
    case 'start':
    case 'subscribe': {
      if (!cmd.arg)
        return reply(c, msg.chat.id, cmd.command === 'start' ? HELP : 'Usage: /subscribe <code>channel</code>');
      const channel = cmd.arg.toLowerCase();
      if (!CHANNEL_REGEX.test(channel)) return reply(c, msg.chat.id, 'That is not a valid channel name.');
      const result = await h.subscribeTelegramChat(channel, chatId, title);
      const text = {
        added: `Subscribed to <b>${escapeHtml(channel)}</b>. New notifications will appear here.`,
        exists: `This chat already receives <b>${escapeHtml(channel)}</b>.`,
        limit: 'This chat has too many subscriptions. Remove some with /unsubscribe first.',
        not_found: `Channel <b>${escapeHtml(channel)}</b> was not found.`,
      }[result];
      return reply(c, msg.chat.id, text);
    }
    case 'unsubscribe': {
      if (!cmd.arg) return reply(c, msg.chat.id, 'Usage: /unsubscribe <code>channel</code>');
      const removed = await h.unlinkTelegram(cmd.arg.toLowerCase(), chatId);
      return reply(c, msg.chat.id, removed ? 'Unsubscribed.' : 'This chat was not subscribed to that channel.');
    }
    case 'stop': {
      const n = await h.unlinkTelegramChat(chatId);
      return reply(c, msg.chat.id, n ? `Stopped ${n} channel(s).` : 'This chat has no subscriptions.');
    }
    case 'list': {
      const subs = await h.listTelegram(chatId);
      if (subs.length === 0)
        return reply(c, msg.chat.id, 'This chat has no subscriptions. Use /subscribe <code>channel</code>.');
      return reply(c, msg.chat.id, `This chat receives:\n${subs.map((s) => `• ${escapeHtml(s.channel)}`).join('\n')}`);
    }
    case 'id':
      return reply(c, msg.chat.id, `Chat id: <code>${chatId}</code>`);
    case 'help':
      return reply(c, msg.chat.id, HELP);
    default:
      return c.json({});
  }
});
