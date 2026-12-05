import { beforeEach, describe, expect, it } from 'vitest';
import { getConfig, uiLoginEnabled } from '../src/config';
import { clearPrincipalCache } from '../src/lib/auth';
import { API_KEY, UI_PASS, UI_USER, call, uniq } from './helpers';

beforeEach(() => clearPrincipalCache());

function ip() {
  return `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
}

describe('API key', () => {
  it('accepts the configured key and rejects others', async () => {
    expect((await call('GET', '/channels')).status).toBe(200);
    const bad = await call('GET', '/channels', { token: API_KEY + 'x' });
    expect(bad.status).toBe(401);
    expect(bad.json.error.code).toBe('UNAUTHORIZED');
    expect(bad.headers.get('www-authenticate')).toBe('Bearer');
    expect((await call('GET', '/channels', { token: null })).status).toBe(401);
  });

  it('does not accept the old base64(user:pass) token format', async () => {
    const legacy = btoa(`${UI_USER}:${UI_PASS}`);
    expect((await call('GET', '/channels', { token: legacy })).status).toBe(401);
  });
});

describe('panel login', () => {
  it('issues an expiring session token that works until logout', async () => {
    const login = await call('POST', '/auth/login', {
      token: null,
      ip: ip(),
      body: { username: UI_USER, password: UI_PASS },
    });
    expect(login.status).toBe(200);
    const { token, expiresAt } = login.json.data;
    expect(token).toMatch(/^nms_[A-Za-z0-9_-]{43}$/);
    expect(expiresAt).toBeGreaterThan(Date.now());

    const session = await call('GET', '/auth/session', { token });
    expect(session.json.data.via).toBe('session');
    expect((await call('GET', '/channels', { token })).status).toBe(200);

    const logout = await call('POST', '/auth/logout', { token });
    expect(logout.json.data.loggedOut).toBe(true);
    clearPrincipalCache();
    expect((await call('GET', '/channels', { token })).status).toBe(401);
  });

  it('rejects wrong and empty credentials', async () => {
    const addr = ip();
    const wrong = await call('POST', '/auth/login', {
      token: null,
      ip: addr,
      body: { username: UI_USER, password: 'nope' },
    });
    expect(wrong.status).toBe(401);
    expect(wrong.json.error.message).toMatch(/4 attempts left/);
    const empty = await call('POST', '/auth/login', { token: null, ip: ip(), body: { username: '', password: '' } });
    expect(empty.status).toBe(401);
    const missing = await call('POST', '/auth/login', { token: null, ip: ip(), body: {} });
    expect(missing.status).toBe(400);
  });

  it('locks an IP after 5 failures, even for the right password', async () => {
    const addr = ip();
    for (let i = 0; i < 4; i++) {
      expect(
        (await call('POST', '/auth/login', { token: null, ip: addr, body: { username: UI_USER, password: 'x' } }))
          .status,
      ).toBe(401);
    }
    const fifth = await call('POST', '/auth/login', {
      token: null,
      ip: addr,
      body: { username: UI_USER, password: 'x' },
    });
    expect(fifth.status).toBe(429);
    expect(Number(fifth.headers.get('retry-after'))).toBeGreaterThan(0);
    const right = await call('POST', '/auth/login', {
      token: null,
      ip: addr,
      body: { username: UI_USER, password: UI_PASS },
    });
    expect(right.status).toBe(429);
    // Another IP is unaffected.
    const other = await call('POST', '/auth/login', {
      token: null,
      ip: ip(),
      body: { username: UI_USER, password: UI_PASS },
    });
    expect(other.status).toBe(200);
  });

  it('API keys can call logout without effect', async () => {
    const res = await call('POST', '/auth/logout');
    expect(res.json.data.loggedOut).toBe(false);
  });
});

describe('config', () => {
  it('disables panel login when credentials are missing or too short', () => {
    const base = { UI_USERNAME: 'admin' } as unknown as Env;
    expect(uiLoginEnabled(getConfig({ ...base } as Env))).toBe(false);
    expect(uiLoginEnabled(getConfig({ ...base, UI_PASSWORD: 'short' } as unknown as Env))).toBe(false);
    expect(
      uiLoginEnabled(getConfig({ ...base, UI_USERNAME: '', UI_PASSWORD: 'long-enough-pass' } as unknown as Env)),
    ).toBe(false);
    expect(uiLoginEnabled(getConfig({ ...base, UI_PASSWORD: 'long-enough-pass' } as unknown as Env))).toBe(true);
  });

  it('falls back to sane defaults for broken numbers', () => {
    const cfg = getConfig({
      MAX_TTL_SECONDS: 'abc',
      DEFAULT_TTL_SECONDS: '5',
      MAX_NOTIFICATIONS_PER_CHANNEL: '-3',
    } as unknown as Env);
    expect(cfg.maxTtlSeconds).toBe(2_592_000);
    expect(cfg.defaultTtlSeconds).toBe(60);
    expect(cfg.maxPerChannel).toBe(1);
  });
});

describe('unused', () => {
  it('uniq produces valid channel names', () => {
    expect(uniq()).toMatch(/^[a-z0-9-]+$/);
  });
});
