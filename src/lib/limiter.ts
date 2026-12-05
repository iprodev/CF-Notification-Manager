/**
 * Best-effort fixed-window rate limiter kept in isolate memory.
 *
 * It cannot stop a request from reaching the Worker (that still counts toward
 * the daily request limit), but it stops abusive clients from reaching the
 * Durable Object and burning its request and row-read quotas.
 */
export class FixedWindowLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  /** Returns 0 when allowed, otherwise the number of seconds to wait. */
  check(key: string, limit: number, now = Date.now()): number {
    let entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      if (this.hits.size >= this.maxKeys) this.hits.clear();
      entry = { count: 0, resetAt: now + this.windowMs };
      this.hits.set(key, entry);
    }
    entry.count++;
    if (entry.count > limit) return Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    return 0;
  }

  reset(): void {
    this.hits.clear();
  }
}
