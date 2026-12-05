/**
 * Send-rate limits of Telegram and of webhook services, kept in memory by the hub.
 *
 * Messages that would go over a limit wait in the retry queue for their turn
 * instead of being sent and rejected. A 429 answer pauses the bot or the webhook
 * for as long as the service asks. After a restart the counts start from zero,
 * which is safe because the services' own 429 answers are still honoured.
 */

export interface Rule {
  max: number;
  windowMs: number;
}

/** Telegram allows about 30 messages per second per bot; stay below it. */
export const TELEGRAM_BOT_RULES: Rule[] = [{ max: 25, windowMs: 1000 }];
/** One message per second in a chat. */
export const TELEGRAM_CHAT_RULES: Rule[] = [{ max: 1, windowMs: 1000 }];
/** Groups, supergroups and channels (negative ids): also at most 20 messages per minute. */
export const TELEGRAM_GROUP_RULES: Rule[] = [...TELEGRAM_CHAT_RULES, { max: 20, windowMs: 60_000 }];
/** Discord: 5 requests per 2 seconds per webhook, and 30 messages per minute in a channel. */
export const DISCORD_RULES: Rule[] = [
  { max: 5, windowMs: 2000 },
  { max: 30, windowMs: 60_000 },
];
/** Slack: about one message per second per incoming webhook. */
export const SLACK_RULES: Rule[] = [{ max: 1, windowMs: 1000 }];

export const TELEGRAM_BOT = 'tg';

export function telegramChatRules(chatId: string): Rule[] {
  return chatId.startsWith('-') ? TELEGRAM_GROUP_RULES : TELEGRAM_CHAT_RULES;
}

/** Spacing between messages that wait for the same key. */
export function spacing(rules: Rule[]): number {
  return Math.max(...rules.map((r) => Math.ceil(r.windowMs / r.max)));
}

export class RateGate {
  /** Send times per key, oldest first. */
  private readonly sent = new Map<string, number[]>();
  /** The next time handed out to a waiting message, so waiting messages are spread out. */
  private readonly queued = new Map<string, number>();
  private readonly paused = new Map<string, number>();

  /** The earliest time a message may go (`now` when it may go at once). */
  availableAt(key: string, rules: Rule[], now: number): number {
    let at = Math.max(now, this.paused.get(key) ?? 0);
    const times = this.sent.get(key);
    if (!times || times.length === 0) return at;
    // Moving forward for one rule can matter for another, so repeat until stable.
    for (let round = 0; round < rules.length + 1; round++) {
      let moved = false;
      for (const r of rules) {
        // Later sends count too (a batch that started a moment later), which only makes this stricter.
        const recent = times.filter((t) => t > at - r.windowMs);
        if (recent.length >= r.max) {
          const next = recent[recent.length - r.max]! + r.windowMs;
          if (next > at) {
            at = next;
            moved = true;
          }
        }
      }
      if (!moved) break;
    }
    return at;
  }

  /** How many messages may go now under one rule. */
  capacity(key: string, rule: Rule, now: number): number {
    if ((this.paused.get(key) ?? 0) > now) return 0;
    const times = this.sent.get(key) ?? [];
    return Math.max(0, rule.max - times.filter((t) => t > now - rule.windowMs).length);
  }

  record(key: string, now: number): void {
    const times = this.sent.get(key) ?? [];
    times.push(now);
    // A minute is the longest window; keep a little more than that.
    while (times.length > 0 && times[0]! <= now - 120_000) times.shift();
    this.sent.set(key, times);
  }

  /**
   * When a message that has to wait should try again: from `at` on, `gapMs` after the last message sent,
   * and for a new message also after every message already waiting (so they keep their order).
   */
  queue(key: string, at: number, gapMs: number, alreadyWaiting = false): number {
    const last = this.sent.get(key)?.at(-1);
    let t = Math.max(at, last === undefined ? 0 : last + gapMs);
    if (!alreadyWaiting) t = Math.max(t, this.queued.get(key) ?? 0);
    this.queued.set(key, Math.max(this.queued.get(key) ?? 0, t + gapMs));
    return t;
  }

  pause(key: string, until: number): void {
    if (until > (this.paused.get(key) ?? 0)) this.paused.set(key, until);
  }

  pausedUntil(key: string): number {
    return this.paused.get(key) ?? 0;
  }

  /** Forgets keys with nothing recent, so the maps stay small. */
  prune(now: number): void {
    if (this.sent.size + this.queued.size + this.paused.size < 2000) return;
    for (const [k, times] of this.sent) if ((times[times.length - 1] ?? 0) <= now - 120_000) this.sent.delete(k);
    for (const [k, t] of this.queued) if (t <= now) this.queued.delete(k);
    for (const [k, t] of this.paused) if (t <= now) this.paused.delete(k);
  }
}
