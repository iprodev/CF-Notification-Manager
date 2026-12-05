import { describe, expect, it } from 'vitest';
import { publicLimiter } from '../src/index';
import { FixedWindowLimiter } from '../src/lib/limiter';
import { call } from './helpers';

describe('rate limiting', () => {
  it('fixed window allows the limit and then asks to wait', () => {
    const l = new FixedWindowLimiter(60_000);
    for (let i = 0; i < 3; i++) expect(l.check('ip', 3, 0)).toBe(0);
    expect(l.check('ip', 3, 1000)).toBe(59);
    expect(l.check('ip', 3, 60_001)).toBe(0);
  });

  it('returns 429 with Retry-After for public reads over the limit', async () => {
    const ip = '203.0.113.77';
    for (let i = 0; i < 200; i++) publicLimiter.check(ip, 120);
    const res = await call('GET', '/feed?channels=x', { token: null, ip });
    expect(res.status).toBe(429);
    expect(res.json.error.code).toBe('RATE_LIMITED');
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    publicLimiter.reset();
  });
});
