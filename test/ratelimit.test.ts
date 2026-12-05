import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationHub } from '../src/hub';
import { RateGate, TELEGRAM_GROUP_RULES } from '../src/push/ratelimit';
import { call, hubStub, send, uniq } from './helpers';
import { deliver, outbound, withPush, type Sent } from './push-helpers';

const DISCORD = `https://discord.com/api/webhooks/123456789012345/${'b'.repeat(40)}`;
const isTelegramSend = (s: Sent) => s.url.endsWith('/sendMessage');

beforeEach(async () => {
  // The limits are counted in memory; start every test from zero.
  await withPush((push) => {
    (push as unknown as { gate: RateGate }).gate = new RateGate();
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const w of (await call('GET', '/webhooks')).json.data) await call('DELETE', `/webhooks/${w.id}`);
});

async function link(channel: string, chatIds: string[]) {
  await withPush((push) => {
    for (const id of chatIds) push.addTelegram(channel, id, 'admin', null, Date.now());
  });
}

async function retryAttempts(): Promise<number[]> {
  return runInDurableObject(hubStub(), async (instance: NotificationHub) =>
    (instance as unknown as { sql: SqlStorage }).sql
      .exec<{ attempts: number }>("SELECT attempts FROM push_retries WHERE kind = 'telegram'")
      .toArray()
      .map((r) => r.attempts),
  );
}

describe('RateGate', () => {
  it('applies every rule and spreads waiting messages', () => {
    const gate = new RateGate();
    const t0 = 1_000_000;
    expect(gate.availableAt('g', TELEGRAM_GROUP_RULES, t0)).toBe(t0);
    for (let i = 0; i < 20; i++) gate.record('g', t0 + i * 1000);
    // One per second, and the 21st message waits until the first leaves the one-minute window.
    expect(gate.availableAt('g', TELEGRAM_GROUP_RULES, t0 + 19_500)).toBe(t0 + 60_000);
    expect(gate.queue('g', t0 + 60_000, 3000)).toBe(t0 + 60_000);
    expect(gate.queue('g', t0 + 60_000, 3000)).toBe(t0 + 63_000);
    // A message that was already waiting keeps its place before new ones.
    expect(gate.queue('g', t0 + 61_000, 3000, true)).toBe(t0 + 61_000);
    expect(gate.queue('g', t0 + 60_000, 3000)).toBe(t0 + 66_000);
    const fresh = new RateGate();
    fresh.record('x', t0);
    expect(fresh.queue('x', t0 + 1000, 3000)).toBe(t0 + 3000); // spaced after the last send
    expect(gate.capacity('g', { max: 20, windowMs: 60_000 }, t0 + 30_000)).toBe(0);
    gate.pause('g', t0 + 90_000);
    expect(gate.availableAt('g', TELEGRAM_GROUP_RULES, t0 + 80_000)).toBe(t0 + 90_000);
  });
});

describe('Telegram rate limits', () => {
  it('sends at most 25 messages per second for the whole bot', async () => {
    const channel = uniq('tgrate');
    const chats = Array.from({ length: 40 }, (_, i) => String(700_000 + i));
    const mock = await outbound(() => Response.json({ ok: true, result: { message_id: 1 } }));
    await link(channel, chats);
    await send(channel);
    const now = Date.now();
    await deliver(now);
    expect(mock.sent.filter(isTelegramSend)).toHaveLength(25);
    await deliver(now + 1_001);
    const sent = mock.sent.filter(isTelegramSend).map((s) => String(s.json.chat_id));
    expect(sent).toHaveLength(40);
    expect(new Set(sent).size).toBe(40);
  });

  it('keeps a group at one message per second and 20 per minute', async () => {
    const channel = uniq('tggroup');
    const mock = await outbound(() => Response.json({ ok: true, result: { message_id: 1 } }));
    await link(channel, ['-100555']);
    for (let i = 0; i < 25; i++) await send(channel, { title: `n${i}` });
    const now = Date.now();
    const times: number[] = [];
    let seen = 0; // the alarm may already have sent the first one
    for (let t = 0; t <= 130_000; t += 500) {
      await deliver(now + t);
      const count = mock.sent.filter(isTelegramSend).length;
      for (; seen < count; seen++) times.push(t);
    }
    expect(times).toHaveLength(25);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(1000);
    for (let i = 20; i < times.length; i++) expect(times[i]! - times[i - 20]!).toBeGreaterThanOrEqual(60_000);
    // Every message arrives, in order.
    expect(mock.sent.filter(isTelegramSend).map((s) => s.json.text.match(/n\d+/)[0])).toEqual(
      Array.from({ length: 25 }, (_, i) => `n${i}`),
    );
  });

  it('pauses the bot on 429 without using up attempts', async () => {
    const channel = uniq('tgflood');
    let flood = true;
    const mock = await outbound(() => {
      if (flood) {
        flood = false;
        return Response.json(
          {
            ok: false,
            error_code: 429,
            description: 'Too Many Requests: retry after 7',
            parameters: { retry_after: 7 },
          },
          { status: 429 },
        );
      }
      return Response.json({ ok: true, result: { message_id: 1 } });
    });
    await link(channel, ['800001']);
    const n = await send(channel);
    const now = Date.now();
    await deliver(now);
    expect(mock.sent.filter(isTelegramSend)).toHaveLength(1);
    expect(await retryAttempts()).toEqual([0]);

    // A second notification waits for the pause too.
    await send(channel);
    await deliver(now + 3_000);
    expect(mock.sent.filter(isTelegramSend)).toHaveLength(1);
    await deliver(now + 7_000);
    await deliver(now + 8_100);
    expect(mock.sent.filter(isTelegramSend)).toHaveLength(3);
    const report = (await call('GET', `/notifications/${channel}/${n.id}/delivery`)).json.data;
    expect(report.transports.telegram).toMatchObject({ sent: 1, failed: 0, retrying: 0 });
  });
});

describe('Webhook rate limits', () => {
  it('sends at most 5 messages per 2 seconds to a Discord webhook', async () => {
    const channel = uniq('whrate');
    const mock = await outbound(() => new Response(null, { status: 204 }));
    await call('POST', '/webhooks', { body: { name: 'd', kind: 'discord', url: DISCORD, channels: [channel] } });
    for (let i = 0; i < 8; i++) await send(channel, { title: `m${i}` });
    const now = Date.now();
    await deliver(now);
    expect(mock.sent.filter((s) => s.url === DISCORD)).toHaveLength(5);
    for (let t = 400; t <= 6000; t += 400) await deliver(now + t);
    expect(mock.sent.filter((s) => s.url === DISCORD)).toHaveLength(8);
  });
});
