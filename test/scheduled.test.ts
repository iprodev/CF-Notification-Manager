import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { NotificationHub } from '../src/hub';
import { nextOccurrence, occurrence, type Repeat } from '../src/schedule';
import { call, hubStub, uniq } from './helpers';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Runs the scheduler as the alarm would at `now`. */
async function fire(now: number) {
  await runInDurableObject(hubStub(), async (instance: NotificationHub) => {
    await (instance as unknown as { fireScheduled(now: number): Promise<void> }).fireScheduled(now);
  });
}

async function items(channel: string) {
  return (await call('GET', `/feed?channels=${channel}`, { token: null })).json.data.items as { title: string }[];
}

describe('recurrence', () => {
  const stockholm = (every: Repeat['every'], extra: Partial<Repeat> = {}): Repeat => ({
    every,
    interval: 1,
    timezone: 'Europe/Stockholm',
    ...extra,
  });

  it('keeps the local time across daylight saving changes', () => {
    const anchor = Date.parse('2026-03-27T09:00:00+01:00'); // CET
    expect(new Date(occurrence(anchor, stockholm('day'), 1)).toISOString()).toBe('2026-03-28T08:00:00.000Z');
    expect(new Date(occurrence(anchor, stockholm('day'), 2)).toISOString()).toBe('2026-03-29T07:00:00.000Z'); // CEST
    expect(new Date(occurrence(anchor, stockholm('week'), 1)).toISOString()).toBe('2026-04-03T07:00:00.000Z');
    expect(occurrence(anchor, stockholm('hour', { interval: 2 }), 3)).toBe(anchor + 6 * HOUR);
    const tehran = { every: 'day', interval: 1, timezone: 'Asia/Tehran' } as Repeat;
    expect(new Date(occurrence(Date.parse('2026-06-01T08:00:00+03:30'), tehran, 1)).toISOString()).toBe(
      '2026-06-02T04:30:00.000Z',
    );
  });

  it('clamps months to their last day', () => {
    const anchor = Date.parse('2026-01-31T12:00:00Z');
    const utc = { every: 'month', interval: 1, timezone: 'UTC' } as Repeat;
    expect(new Date(occurrence(anchor, utc, 1)).toISOString()).toBe('2026-02-28T12:00:00.000Z');
    expect(new Date(occurrence(anchor, utc, 2)).toISOString()).toBe('2026-03-31T12:00:00.000Z');
    expect(new Date(occurrence(anchor, { ...utc, interval: 12 }, 1)).toISOString()).toBe('2027-01-31T12:00:00.000Z');
  });

  it('skips missed runs and stops at count or until', () => {
    const anchor = Date.parse('2026-01-01T00:00:00Z');
    const daily = { every: 'day', interval: 1, timezone: 'UTC' } as Repeat;
    expect(nextOccurrence(anchor, daily, 0, 1, anchor + 10.5 * DAY)).toEqual({ index: 11, at: anchor + 11 * DAY });
    expect(nextOccurrence(anchor, { ...daily, count: 3 }, 2, 3, anchor)).toBeNull();
    expect(nextOccurrence(anchor, { ...daily, until: anchor + 1.5 * DAY }, 1, 2, anchor)).toBeNull();
    expect(nextOccurrence(anchor, null, 0, 1, anchor)).toBeNull();
  });
});

describe('scheduled notifications', () => {
  it('validates the schedule', async () => {
    const base = { channel: 'x', title: 't', body: 'b' };
    const now = Date.now();
    for (const body of [
      { ...base, sendAt: now - 3_600_000 },
      { ...base, sendAt: now + 400 * DAY },
      { ...base, sendAt: 'tomorrow' },
      { ...base, sendAt: now + HOUR, repeat: { every: 'day', timezone: 'Mars/Olympus' } },
      { ...base, sendAt: now + HOUR, repeat: { every: 'minute' } },
      { ...base, sendAt: now + HOUR, repeat: { every: 'day', until: now } },
      { title: 't', body: 'b', sendAt: now + HOUR },
      { ...base, channels: ['y'], sendAt: now + HOUR },
    ]) {
      const res = await call('POST', '/scheduled', { body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('sends once at the given time', async () => {
    const ch = uniq('once');
    const at = Date.now() + HOUR;
    const res = await call('POST', '/scheduled', {
      body: { channel: ch, title: 'Later', body: 'x', format: 'text', sendAt: new Date(at).toISOString() },
    });
    expect(res.status).toBe(201);
    expect(res.json.data).toMatchObject({
      channels: [ch],
      title: 'Later',
      sendAt: at,
      repeat: null,
      sentCount: 0,
    });
    const id = res.json.data.id;
    expect((await call('GET', `/scheduled/${id}`)).json.data.id).toBe(id);

    await fire(at - 1000);
    expect(await items(ch)).toEqual([]);
    await fire(at + 1000);
    expect((await items(ch)).map((n) => n.title)).toEqual(['Later']);
    expect((await call('GET', `/scheduled/${id}`)).status).toBe(404);
  });

  it('repeats with a count and can be cancelled', async () => {
    const ch = uniq('rep');
    const at = Date.now() + HOUR;
    const res = await call('POST', '/scheduled', {
      body: {
        channel: ch,
        title: 'Daily',
        body: 'x',
        sendAt: at,
        repeat: { every: 'day', count: 2, timezone: 'Europe/Stockholm' },
      },
    });
    const id = res.json.data.id;
    await fire(at);
    const after = (await call('GET', `/scheduled/${id}`)).json.data;
    expect(after).toMatchObject({ sentCount: 1, sendAt: at + DAY });
    await fire(at + DAY);
    expect((await items(ch)).length).toBe(2);
    expect((await call('GET', `/scheduled/${id}`)).status).toBe(404); // count reached

    const weekly = await call('POST', '/scheduled', {
      body: { channel: ch, title: 'Weekly', body: 'x', sendAt: at, repeat: { every: 'week' } },
    });
    expect((await call('DELETE', `/scheduled/${weekly.json.data.id}`)).json.data).toEqual({ deleted: true });
    await fire(at + 8 * DAY);
    expect((await items(ch)).some((n) => n.title === 'Weekly')).toBe(false);
  });

  it('fills in templates when scheduling and honours Idempotency-Key', async () => {
    const tpl = uniq('stpl');
    await call('PUT', `/templates/${tpl}`, { body: { title: 'Reminder: {{what}}', body: 'Soon', format: 'text' } });
    const ch = uniq('sti');
    const body = { channel: ch, template: tpl, vars: { what: 'meeting' }, sendAt: Date.now() + HOUR };
    const first = await call('POST', '/scheduled', { body, headers: { 'Idempotency-Key': `k-${ch}` } });
    expect(first.json.data.title).toBe('Reminder: meeting');
    const again = await call('POST', '/scheduled', { body, headers: { 'Idempotency-Key': `k-${ch}` } });
    expect(again.status).toBe(200);
    expect(again.headers.get('idempotency-replayed')).toBe('true');
    expect(again.json.data.id).toBe(first.json.data.id);
  });

  it('limits keys to their channels and stops schedules of revoked keys', async () => {
    const prefix = uniq('sk');
    const created = (
      await call('POST', '/keys', { body: { name: 's', scopes: ['publish'], channels: [`${prefix}-*`] } })
    ).json.data;
    const other = (await call('POST', '/keys', { body: { name: 'o', scopes: ['publish'], channels: ['elsewhere-*'] } }))
      .json.data;
    const at = Date.now() + HOUR;
    expect(
      (
        await call('POST', '/scheduled', {
          token: created.token,
          body: { channel: 'nope', title: 't', body: 'b', sendAt: at },
        })
      ).status,
    ).toBe(403);
    const mine = await call('POST', '/scheduled', {
      token: created.token,
      body: { channel: `${prefix}-a`, title: 'Mine', body: 'b', sendAt: at },
    });
    expect(mine.status).toBe(201);
    const id = mine.json.data.id;
    expect(mine.json.data.createdBy).toBe(created.key.id);

    expect(
      (await call('GET', '/scheduled', { token: created.token })).json.data.map((s: { id: string }) => s.id),
    ).toEqual([id]);
    expect((await call('GET', `/scheduled/${id}`, { token: other.token })).status).toBe(404);
    expect((await call('DELETE', `/scheduled/${id}`, { token: other.token })).status).toBe(404);

    // "all" resolves to the key's channels at send time.
    await call('POST', '/channels', { body: { name: `${prefix}-b` } });
    await call('POST', '/channels', { body: { name: uniq('not-mine') } });
    const all = await call('POST', '/scheduled', {
      token: created.token,
      body: { all: true, title: 'All', body: 'b', sendAt: at },
    });
    expect(all.json.data.channels).toBeNull();

    await call('DELETE', `/keys/${created.key.id}`);
    await fire(at + 1000);
    expect(await items(`${prefix}-a`)).toEqual([]);
    expect((await call('GET', `/scheduled/${id}`)).status).toBe(404);
    expect((await call('GET', `/scheduled/${all.json.data.id}`)).status).toBe(404);
  });

  it('sends "all" to every channel the creator may publish to', async () => {
    const prefix = uniq('sall');
    const k = (await call('POST', '/keys', { body: { name: 's', scopes: ['publish'], channels: [`${prefix}-*`] } }))
      .json.data;
    await call('POST', '/channels', { body: { name: `${prefix}-a` } });
    const outsider = uniq('outsider');
    await call('POST', '/channels', { body: { name: outsider } });
    const at = Date.now() + HOUR;
    await call('POST', '/scheduled', { token: k.token, body: { all: true, title: 'To all', body: 'b', sendAt: at } });
    await fire(at + 1000);
    expect((await items(`${prefix}-a`)).map((n) => n.title)).toEqual(['To all']);
    expect(await items(outsider)).toEqual([]);
  });
});
