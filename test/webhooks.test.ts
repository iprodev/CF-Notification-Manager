import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NotificationHub } from '../src/hub';
import { classifyWebhook, webhookSignature, webhookUrlProblem } from '../src/push/webhooks';
import { call, hubStub, send, uniq } from './helpers';
import { deliver, outbound, type Sent } from './push-helpers';

const DISCORD = `https://discord.com/api/webhooks/123456789012345/${'a'.repeat(40)}`;
const SLACK = 'https://hooks.slack.com/services/T0001/B0001/abcdefghijkl';
const JSON_URL = 'https://hooks.example.org/notify';

afterEach(async () => {
  vi.restoreAllMocks();
  // Webhooks are global: remove them so other tests never see them.
  for (const w of (await call('GET', '/webhooks')).json.data) await call('DELETE', `/webhooks/${w.id}`);
});

async function create(body: Record<string, unknown>) {
  const res = await call('POST', '/webhooks', { body });
  expect(res.status, res.text).toBe(201);
  return res.json.data;
}

async function setFailures(id: string, failures: number) {
  await runInDurableObject(hubStub(), async (instance: NotificationHub) => {
    const push = (instance as unknown as { push: { webhooks: { cache: unknown } } }).push;
    (instance as unknown as { sql: SqlStorage }).sql.exec(
      'UPDATE webhooks SET failures = ? WHERE id = ?',
      failures,
      id,
    );
    push.webhooks.cache = null;
  });
}

const to = (url: string) => (s: Sent) => s.url === url;

describe('webhook management', () => {
  it('is only for the owner', async () => {
    const key = (
      await call('POST', '/keys', { body: { name: 'm', scopes: ['manage', 'publish', 'read'], channels: ['*'] } })
    ).json.data.token;
    expect((await call('GET', '/webhooks', { token: key })).status).toBe(403);
    expect(
      (await call('POST', '/webhooks', { token: key, body: { name: 'x', kind: 'json', url: JSON_URL } })).status,
    ).toBe(403);
    expect((await call('GET', '/webhooks', { token: null })).status).toBe(401);
  });

  it('validates URLs for each kind', async () => {
    const bad: [string, string][] = [
      ['discord', 'https://example.org/api/webhooks/1/abc'],
      ['discord', 'http://discord.com/api/webhooks/123456789012345/' + 'a'.repeat(40)],
      ['slack', 'https://hooks.slack.com.evil.org/services/T/B/x'],
      ['json', 'http://hooks.example.org/x'],
      ['json', 'https://127.0.0.1/x'],
      ['json', 'https://localhost/x'],
      ['json', 'https://user:pass@hooks.example.org/x'],
      ['json', 'https://[::1]/x'],
      ['json', 'https://service.internal/x'],
      ['json', 'not a url'],
    ];
    for (const [kind, url] of bad) {
      const res = await call('POST', '/webhooks', { body: { name: 'x', kind, url } });
      expect(res.status, `${kind} ${url}`).toBe(400);
    }
    expect(webhookUrlProblem('json', 'https://my-api.workers.dev/x', 'my-api.workers.dev')).toMatch(/this API/);
    expect((await call('POST', '/webhooks', { body: { name: 'x', kind: 'teams', url: JSON_URL } })).status).toBe(400);
    expect(
      (await call('POST', '/webhooks', { body: { name: 'x', kind: 'json', url: JSON_URL, channels: ['Bad Name'] } }))
        .status,
    ).toBe(400);
    expect(
      (await call('POST', '/webhooks', { body: { name: 'x', kind: 'json', url: JSON_URL, extra: 1 } })).status,
    ).toBe(400);
  });

  it('creates, lists, updates and deletes webhooks', async () => {
    const discord = await create({ name: 'Team chat', kind: 'discord', url: DISCORD });
    expect(discord).toMatchObject({
      name: 'Team chat',
      kind: 'discord',
      channels: ['*'],
      types: null,
      secret: null,
      enabled: true,
      failures: 0,
    });
    expect(discord.id).toMatch(/^wh_/);
    const json = await create({ name: 'Backend', kind: 'json', url: JSON_URL, channels: ['shop-*'], types: ['error'] });
    expect(json.secret).toMatch(/^whsec_[A-Za-z0-9_-]{32}$/);

    const list = (await call('GET', '/webhooks')).json.data;
    expect(list.map((w: { id: string }) => w.id).sort()).toEqual([discord.id, json.id].sort());
    expect((await call('GET', `/webhooks/${json.id}`)).json.data.url).toBe(JSON_URL);

    const patched = (
      await call('PATCH', `/webhooks/${json.id}`, {
        body: { name: 'Backend 2', types: null, channels: ['shop-*', 'billing'], rotateSecret: true },
      })
    ).json.data;
    expect(patched).toMatchObject({ name: 'Backend 2', types: null, channels: ['shop-*', 'billing'] });
    expect(patched.secret).not.toBe(json.secret);
    expect((await call('PATCH', `/webhooks/${discord.id}`, { body: { url: JSON_URL } })).status).toBe(400);
    expect((await call('PATCH', `/webhooks/${discord.id}`, { body: { kind: 'json' } })).status).toBe(400);

    expect((await call('DELETE', `/webhooks/${discord.id}`)).json.data).toEqual({ deleted: true });
    expect((await call('DELETE', `/webhooks/${discord.id}`)).status).toBe(404);
    expect((await call('GET', '/webhooks/nope')).status).toBe(404);
    expect((await call('GET', '/push/stats')).json.data.webhooks).toEqual({ total: 1, enabled: 1 });
  });
});

describe('webhook delivery', () => {
  it('posts Discord embeds without mentions or markdown from the body', async () => {
    const channel = uniq('wh');
    const mock = await outbound(() => new Response(null, { status: 204 }));
    await create({ name: 'd', kind: 'discord', url: DISCORD, channels: [channel] });
    const n = await send(channel, {
      title: 'Deploy failed',
      body: '@everyone see [this](https://evil.example) *now*',
      format: 'text',
      type: 'error',
      url: 'https://ci.example.org/run/1',
    });
    await deliver();
    const posts = mock.sent.filter(to(DISCORD));
    expect(posts).toHaveLength(1);
    const msg = posts[0]!.json;
    expect(msg.allowed_mentions).toEqual({ parse: [] });
    expect(msg.embeds[0]).toMatchObject({
      title: '❌ Deploy failed',
      url: 'https://ci.example.org/run/1',
      color: 0xef4444,
      footer: { text: channel },
      timestamp: new Date(n.createdAt).toISOString(),
    });
    expect(msg.embeds[0].description).toBe('@everyone see \\[this\\]\\(https://evil.example\\) \\*now\\*');
  });

  it('posts Slack blocks with escaped text', async () => {
    const channel = uniq('wh');
    const mock = await outbound(() => new Response('ok'));
    await create({ name: 's', kind: 'slack', url: SLACK, channels: [channel] });
    await send(channel, {
      title: 'A <b> & c',
      body: 'Line one\nLine two',
      format: 'text',
      url: 'https://x.example.org/?a=1&b=2',
    });
    await deliver();
    const msg = mock.sent.find(to(SLACK))!.json;
    expect(msg.text).toBe('ℹ️ A &lt;b&gt; &amp; c');
    expect(msg.blocks[0]).toEqual({ type: 'header', text: { type: 'plain_text', text: 'ℹ️ A <b> & c', emoji: true } });
    expect(msg.blocks[1].text).toEqual({ type: 'plain_text', text: 'Line one\nLine two', emoji: true });
    expect(msg.blocks[2].elements[0].text).toBe(
      `*${channel}*  ·  <https://x.example.org/?a=1&amp;b=2|https://x.example.org/?a=1&amp;b=2>`,
    );
  });

  it('signs JSON webhooks and sends the whole notification', async () => {
    const channel = uniq('wh');
    const mock = await outbound(() => new Response('ok'));
    const hook = await create({ name: 'j', kind: 'json', url: JSON_URL, channels: [channel] });
    const n = await send(channel, { data: { orderId: 7 } });
    await deliver();
    const post = mock.sent.find(to(JSON_URL))!;
    const body = new TextDecoder().decode(post.body);
    const ts = Number(post.headers.get('x-webhook-timestamp'));
    expect(Math.abs(ts - Date.now() / 1000)).toBeLessThan(60);
    expect(post.headers.get('x-webhook-id')).toBe(hook.id);
    expect(post.headers.get('x-webhook-event')).toBe('notification.created');
    expect(post.headers.get('x-webhook-signature')).toBe(await webhookSignature(hook.secret, ts, body));

    // Independent check of the documented scheme: HMAC-SHA256 over "<timestamp>.<body>", hex.
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(hook.secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    const sig = post.headers.get('x-webhook-signature')!.slice(3);
    const bytes = Uint8Array.from(sig.match(/../g)!.map((h) => parseInt(h, 16)));
    expect(await crypto.subtle.verify('HMAC', key, bytes, new TextEncoder().encode(`${ts}.${body}`))).toBe(true);

    expect(post.json).toMatchObject({
      event: 'notification.created',
      webhookId: hook.id,
      notification: { id: n.id, channel, title: 'Title', body: n.body, data: { orderId: 7 } },
    });
  });

  it('filters by channel pattern, type and enabled state', async () => {
    const prefix = uniq('flt');
    const mock = await outbound(() => new Response('ok'));
    const hook = await create({ name: 'j', kind: 'json', url: JSON_URL, channels: [`${prefix}-*`], types: ['error'] });
    await send(`${prefix}-a`, { type: 'info' });
    await send(uniq('other'), { type: 'error' });
    await send(`${prefix}-b`, { type: 'error', title: 'match' });
    await call('PATCH', `/webhooks/${hook.id}`, { body: { enabled: false } });
    await send(`${prefix}-c`, { type: 'error', title: 'off' });
    await deliver();
    expect(mock.sent.filter(to(JSON_URL)).map((s) => s.json.notification.title)).toEqual(['match']);
  });

  it('turns off deleted webhooks and reports failures', async () => {
    const channel = uniq('wh');
    await outbound(() => Response.json({ message: 'Unknown Webhook', code: 10015 }, { status: 404 }));
    const hook = await create({ name: 'd', kind: 'discord', url: DISCORD, channels: [channel] });
    const n = await send(channel);
    await deliver();
    const after = (await call('GET', `/webhooks/${hook.id}`)).json.data;
    expect(after.enabled).toBe(false);
    expect(after.lastError).toMatch(/^HTTP 404/);
    const report = (await call('GET', `/notifications/${channel}/${n.id}/delivery`)).json.data;
    expect(report.transports.webhooks).toMatchObject({ sent: 0, failed: 1 });

    // Turning it back on starts the failure count again.
    const on = (await call('PATCH', `/webhooks/${hook.id}`, { body: { enabled: true } })).json.data;
    expect(on).toMatchObject({ enabled: true, failures: 0 });
  });

  it('retries rate-limited messages after Retry-After', async () => {
    const channel = uniq('wh');
    let calls = 0;
    const mock = await outbound(() =>
      ++calls === 1
        ? new Response('{"retry_after": 2.5}', { status: 429, headers: { 'Retry-After': '3' } })
        : new Response(null, { status: 204 }),
    );
    await create({ name: 'd', kind: 'discord', url: DISCORD, channels: [channel] });
    const n = await send(channel);
    const now = Date.now();
    await deliver(now);
    expect(mock.sent.filter(to(DISCORD))).toHaveLength(1);
    const pending = (await call('GET', `/notifications/${channel}/${n.id}/delivery`)).json.data;
    expect(pending.status).toBe('sending');
    expect(pending.transports.webhooks.retrying).toBe(1);

    await deliver(now + 31_000);
    expect(mock.sent.filter(to(DISCORD))).toHaveLength(2);
    const done = (await call('GET', `/notifications/${channel}/${n.id}/delivery`)).json.data;
    expect(done).toMatchObject({ status: 'done', totals: { sent: 1, failed: 0, retrying: 0 } });
  });

  it('turns a webhook off after 20 rejected messages', async () => {
    const channel = uniq('wh');
    await outbound(() => new Response('bad', { status: 400 }));
    const hook = await create({ name: 'j', kind: 'json', url: JSON_URL, channels: [channel] });
    await send(channel);
    await deliver();
    expect((await call('GET', `/webhooks/${hook.id}`)).json.data).toMatchObject({ enabled: true, failures: 1 });
    await setFailures(hook.id, 19);
    await send(channel);
    await deliver();
    const off = (await call('GET', `/webhooks/${hook.id}`)).json.data;
    expect(off).toMatchObject({ enabled: false, failures: 20 });
    expect(off.lastError).toMatch(/turned off after 20 failures/);
  });

  it('sends a test message on request', async () => {
    const mock = await outbound((s) =>
      s.url === SLACK ? new Response('ok') : new Response('no_service', { status: 404 }),
    );
    const channel = uniq('wh');
    const good = await create({ name: 's', kind: 'slack', url: SLACK, channels: [channel] });
    const bad = await create({ name: 'd', kind: 'discord', url: DISCORD, channels: [channel] });
    const ok = (await call('POST', `/webhooks/${good.id}/test`)).json.data;
    expect(ok).toMatchObject({ delivered: true, httpStatus: 200, detail: null });
    expect(ok.webhook.lastSuccessAt).toBeGreaterThan(0);
    expect(mock.sent.find(to(SLACK))!.json.blocks[0].text.text).toBe('✅ Test notification');
    const failed = (await call('POST', `/webhooks/${bad.id}/test`)).json.data;
    expect(failed).toMatchObject({ delivered: false, httpStatus: 404 });
    // A test never turns a webhook off.
    expect(failed.webhook).toMatchObject({ enabled: true, failures: 0, lastError: 'HTTP 404 no_service' });
  });

  it('classifies responses', () => {
    const h = new Headers();
    expect(classifyWebhook('json', 201, h, '').status).toBe('sent');
    expect(classifyWebhook('json', 503, h, '').status).toBe('retry');
    expect(classifyWebhook('json', 408, h, '').status).toBe('retry');
    expect(classifyWebhook('json', 410, h, '').status).toBe('gone');
    expect(classifyWebhook('json', 401, h, '').status).toBe('failed');
    expect(classifyWebhook('slack', 403, h, 'invalid_token').status).toBe('gone');
    expect(classifyWebhook('discord', 401, h, '').status).toBe('gone');
    expect(classifyWebhook('discord', 400, h, '').status).toBe('failed');
    expect(classifyWebhook('discord', 429, new Headers({ 'Retry-After': '0.4' }), '')).toMatchObject({
      status: 'retry',
      retryAfterSeconds: 1,
    });
  });
});
