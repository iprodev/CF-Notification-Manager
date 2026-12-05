/** Scheduled and recurring notifications: storage schema and calendar arithmetic. */

export const SCHEDULED_SCHEMA = `
CREATE TABLE IF NOT EXISTS scheduled (
  id TEXT PRIMARY KEY,
  channels TEXT,
  content TEXT NOT NULL,
  ttl_seconds INTEGER NOT NULL,
  max_per_channel INTEGER NOT NULL,
  send_at INTEGER NOT NULL,
  anchor INTEGER NOT NULL,
  repeat TEXT,
  occurrence INTEGER NOT NULL DEFAULT 0,
  sent_count INTEGER NOT NULL DEFAULT 0,
  last_sent_at INTEGER,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS scheduled_due ON scheduled (send_at);
`;

export const MAX_SCHEDULED = 1000;
export const MAX_SCHEDULE_AHEAD_MS = 366 * 86_400_000;

export type RepeatUnit = 'hour' | 'day' | 'week' | 'month';

export interface Repeat {
  every: RepeatUnit;
  /** Every `interval` units, for example every 2 weeks. */
  interval: number;
  /** IANA time zone; days, weeks and months keep the same local time across daylight saving changes. */
  timezone: string;
  /** Total number of sends, the first one included. */
  count?: number;
  /** No sends after this time (Unix ms). */
  until?: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export function validTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock time in `timeZone` as if it were UTC (milliseconds dropped). */
function localAsUtc(instant: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(instant))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
}

/** The instant whose wall-clock time in `timeZone` is `local` (given as if UTC). */
function utcFromLocal(local: number, timeZone: string): number {
  const offset1 = localAsUtc(local, timeZone) - local;
  let guess = local - offset1;
  const offset2 = localAsUtc(guess, timeZone) - guess;
  if (offset2 !== offset1) guess = local - offset2; // crossed a daylight saving change
  return guess;
}

/** Time of the `index`-th send (0 is the first). */
export function occurrence(anchor: number, repeat: Repeat, index: number): number {
  const step = index * repeat.interval;
  if (repeat.every === 'hour') return anchor + step * 3_600_000;
  const ms = anchor % 1000;
  const local = new Date(localAsUtc(anchor, repeat.timezone));
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const d = local.getUTCDate();
  const time = [local.getUTCHours(), local.getUTCMinutes(), local.getUTCSeconds()] as const;
  let target: number;
  if (repeat.every === 'month') {
    const month = m + step;
    // The 31st becomes the last day of shorter months.
    const lastDay = new Date(Date.UTC(y, month + 1, 0)).getUTCDate();
    target = Date.UTC(y, month, Math.min(d, lastDay), ...time);
  } else {
    target = Date.UTC(y, m, d + step * (repeat.every === 'week' ? 7 : 1), ...time);
  }
  return utcFromLocal(target, repeat.timezone) + ms;
}

/**
 * The next send after occurrence `index` that is later than `now`, skipping any that were
 * missed. Null when the schedule has finished (count or until reached).
 */
export function nextOccurrence(
  anchor: number,
  repeat: Repeat | null,
  index: number,
  sentCount: number,
  now: number,
): { index: number; at: number } | null {
  if (!repeat) return null;
  if (repeat.count !== undefined && sentCount >= repeat.count) return null;
  let next = index + 1;
  let at = occurrence(anchor, repeat, next);
  if (at <= now) {
    // Jump close to now instead of stepping through a long outage one by one.
    const approx = { hour: 3_600_000, day: 86_400_000, week: 604_800_000, month: 2_629_746_000 }[repeat.every];
    next = Math.max(next, Math.floor((now - anchor) / (approx * repeat.interval)) - 1);
    at = occurrence(anchor, repeat, next);
    while (at <= now) at = occurrence(anchor, repeat, ++next);
  }
  if (repeat.until !== undefined && at > repeat.until) return null;
  return { index: next, at };
}
