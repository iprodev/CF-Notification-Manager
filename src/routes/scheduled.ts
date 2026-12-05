import { Hono } from 'hono';
import { hub, type AppEnv } from '../context';
import { assertScope, requireAuth } from '../lib/auth';
import { resolveContent } from '../lib/content';
import { ApiError, ok, readJson, validationError } from '../lib/http';
import { scheduleSchema } from '../lib/schemas';
import { MAX_SCHEDULE_AHEAD_MS, MAX_SCHEDULED, validTimeZone, type Repeat } from '../schedule';
import { channelMatches, type Principal, type ScheduledInfo } from '../types';
import { buildContent, idempotency } from './notify';

export const scheduledRoutes = new Hono<AppEnv>();

/** A key sees schedules it created and those whose channels it may all publish to. */
function visible(p: Principal, s: ScheduledInfo): boolean {
  if (p.kind === 'admin') return true;
  if (s.createdBy === p.keyId) return true;
  return s.channels !== null && s.channels.every((ch) => channelMatches(ch, p.channels));
}

function invalid(path: string, message: string): ApiError {
  return new ApiError(400, 'INVALID_BODY', `${path}: ${message}`, [{ path, message }]);
}

scheduledRoutes.post('/scheduled', requireAuth('publish'), async (c) => {
  const json = await readJson(c);
  const parsed = scheduleSchema.safeParse(json);
  if (!parsed.success) throw validationError(parsed.error);
  const { channel, channels, all, sendAt, repeat, ...fields } = parsed.data;
  const principal = c.get('principal');
  const cfg = c.get('cfg');

  const targets = all ? null : [...new Set(channel ? [channel] : (channels ?? []))];
  for (const name of targets ?? []) assertScope(principal, 'publish', name);

  const now = Date.now();
  if (sendAt < now - 60_000) throw invalid('sendAt', 'is in the past');
  if (sendAt > now + MAX_SCHEDULE_AHEAD_MS) throw invalid('sendAt', 'must be within 366 days');
  let rule: Repeat | null = null;
  if (repeat) {
    if (!validTimeZone(repeat.timezone))
      throw invalid('repeat.timezone', 'is not an IANA time zone such as Europe/Stockholm');
    if (repeat.until !== undefined && repeat.until < sendAt) throw invalid('repeat.until', 'is before sendAt');
    rule = { every: repeat.every, interval: repeat.interval, timezone: repeat.timezone };
    if (repeat.count !== undefined) rule.count = repeat.count;
    if (repeat.until !== undefined) rule.until = repeat.until;
  }

  const input = await resolveContent(c, fields);
  const result = await hub(c.env).schedule({
    channels: targets,
    content: await buildContent(input),
    ttlSeconds: Math.min(input.ttl ?? cfg.defaultTtlSeconds, cfg.maxTtlSeconds),
    maxPerChannel: cfg.maxPerChannel,
    sendAt: Math.max(sendAt, now),
    repeat: rule,
    createdBy: principal.kind === 'admin' ? 'admin' : principal.keyId,
    idempotency: await idempotency(c, 'scheduled', json),
  });
  if (!result.ok) {
    if (result.code === 'LIMIT')
      throw new ApiError(400, 'INVALID_BODY', `At most ${MAX_SCHEDULED} scheduled notifications`);
    throw new ApiError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'This Idempotency-Key was already used with a different request body (keys are kept for 24 hours)',
    );
  }
  if (result.replayed) c.header('Idempotency-Replayed', 'true');
  return ok(c, result.scheduled, result.replayed ? 200 : 201);
});

scheduledRoutes.get('/scheduled', requireAuth('publish'), async (c) => {
  const p = c.get('principal');
  return ok(
    c,
    (await hub(c.env).listScheduled()).filter((s) => visible(p, s)),
  );
});

scheduledRoutes.get('/scheduled/:id', requireAuth('publish'), async (c) => {
  const s = await hub(c.env).getScheduled(c.req.param('id'));
  if (!s || !visible(c.get('principal'), s)) throw new ApiError(404, 'NOT_FOUND', 'Scheduled notification not found');
  return ok(c, s);
});

scheduledRoutes.delete('/scheduled/:id', requireAuth('publish'), async (c) => {
  const h = hub(c.env);
  const s = await h.getScheduled(c.req.param('id'));
  if (!s || !visible(c.get('principal'), s)) throw new ApiError(404, 'NOT_FOUND', 'Scheduled notification not found');
  await h.cancelScheduled(s.id);
  return ok(c, { deleted: true });
});
