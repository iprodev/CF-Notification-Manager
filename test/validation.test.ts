import { describe, expect, it } from 'vitest';
import { call, send, uniq } from './helpers';

describe('request validation', () => {
  it('returns 400 with details instead of 500 for invalid bodies', async () => {
    const res = await call('POST', '/notify', { body: { channel: 'ok', body: 'x' } });
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe('INVALID_BODY');
    expect(res.json.error.details[0].path).toBe('title');
  });

  it('flags bad channel names with INVALID_CHANNEL', async () => {
    for (const channel of ['BAD', 'a b', '-x', 'x-', 'a'.repeat(65)]) {
      const res = await call('POST', '/notify', { body: { channel, title: 't', body: 'b' } });
      expect(res.json.error.code, channel).toBe('INVALID_CHANNEL');
    }
  });

  it('rejects ttl below 60 seconds and clamps ttl above the maximum', async () => {
    const low = await call('POST', '/notify', { body: { channel: uniq(), title: 't', body: 'b', ttl: 30 } });
    expect(low.status).toBe(400);
    const high = await send(uniq(), { ttl: 10 ** 9 });
    expect(high.expiresAt - high.createdAt).toBe(2_592_000 * 1000);
  });

  it('rejects unknown fields so typos are caught', async () => {
    const res = await call('POST', '/notify', { body: { channel: 'x', title: 't', body: 'b', tilte: 'oops' } });
    expect(res.status).toBe(400);
  });

  it('rejects bodies that are empty after sanitizing', async () => {
    const res = await call('POST', '/notify', { body: { channel: uniq(), title: 't', body: '<script>x</script>' } });
    expect(res.status).toBe(400);
    expect(res.json.error.message).toMatch(/no visible content/);
  });

  it('checks JSON, content type and size', async () => {
    expect((await call('POST', '/notify', { body: '{bad' })).json.error.code).toBe('INVALID_BODY');
    const wrongType = await call('POST', '/notify', { body: 'x', headers: { 'Content-Type': 'text/plain' } });
    expect(wrongType.status).toBe(415);
    const big = await call('POST', '/notify', { body: { channel: 'x', title: 't', body: 'b'.repeat(70_000) } });
    expect(big.status).toBe(413);
    const bigData = await call('POST', '/notify', {
      body: { channel: 'x', title: 't', body: 'b', data: { blob: 'x'.repeat(9000) } },
    });
    expect(bigData.status).toBe(400);
  });

  it('validates list query parameters and cursors', async () => {
    const channel = uniq();
    await send(channel);
    await send(channel);
    expect((await call('GET', `/notifications/${channel}?limit=500`)).json.error.code).toBe('INVALID_QUERY');
    expect((await call('GET', `/notifications/${channel}?cursor=garbage`)).json.error.code).toBe('INVALID_CURSOR');
    const page = await call('GET', `/notifications/${channel}?limit=1`);
    const cursor = page.json.meta.cursor;
    const mismatch = await call('GET', `/notifications/${channel}?limit=1&order=asc&cursor=${cursor}`);
    expect(mismatch.json.error.code).toBe('INVALID_CURSOR');
  });

  it('answers 405 with an Allow header and JSON 404 for unknown routes', async () => {
    const res = await call('PUT', '/notify', { body: {} });
    expect(res.status).toBe(405);
    expect(res.json.error.code).toBe('METHOD_NOT_ALLOWED');
    expect(res.headers.get('allow')).toContain('POST');
    const missing = await call('GET', '/nope');
    expect(missing.status).toBe(404);
    expect(missing.json.error.code).toBe('NOT_FOUND');
    expect(missing.headers.get('x-content-type-options')).toBe('nosniff');
    const thrown = await call('POST', '/notify', { body: '{bad' });
    expect(thrown.headers.get('x-content-type-options')).toBe('nosniff');
    expect(thrown.headers.get('cache-control')).toBe('no-store');
  });

  it('validates Idempotency-Key', async () => {
    const res = await call('POST', '/notify', {
      body: { channel: uniq(), title: 't', body: 'b' },
      headers: { 'Idempotency-Key': 'x'.repeat(200) },
    });
    expect(res.status).toBe(400);
  });
});

describe('security headers and CORS', () => {
  it('sets nosniff and no-store on API responses', async () => {
    const res = await call('GET', '/health', { token: null });
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('allows any origin for public reads but not for admin routes by default', async () => {
    const pub = await call('GET', '/health', { token: null, headers: { Origin: 'https://site.example' } });
    expect(pub.headers.get('access-control-allow-origin')).toBe('*');
    const admin = await call('GET', '/channels', { headers: { Origin: 'https://site.example' } });
    expect(admin.headers.get('access-control-allow-origin')).toBeNull();
  });
});
