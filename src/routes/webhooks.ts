import { Hono } from 'hono';
import { z } from 'zod';
import { hub, type AppContext, type AppEnv } from '../context';
import { requireAuth } from '../lib/auth';
import { ApiError, ok, readJson, validationError } from '../lib/http';
import { MAX_WEBHOOKS, WEBHOOK_KINDS, webhookUrlProblem, type WebhookKind } from '../push/webhooks';
import { NOTIFICATION_TYPES } from '../types';
import { CHANNEL_PATTERN } from './keys';

/** Outgoing webhooks (Discord, Slack, signed JSON). They can forward private channels, so only the owner manages them. */
export const webhookRoutes = new Hono<AppEnv>();

const unique = <T>(items: T[]) => [...new Set(items)];
const patterns = z
  .array(z.string().regex(CHANNEL_PATTERN, 'must be a channel name, a prefix ending in "*", or "*"'))
  .min(1)
  .max(50)
  .transform(unique);
const types = z.array(z.enum(NOTIFICATION_TYPES)).min(1).transform(unique).nullable();
const name = z.string().trim().min(1).max(100);
const url = z.string().trim().min(1);

const createSchema = z.strictObject({
  name,
  kind: z.enum(WEBHOOK_KINDS),
  url,
  channels: patterns.default(['*']),
  types: types.optional(),
  enabled: z.boolean().default(true),
});

const patchSchema = z.strictObject({
  name: name.optional(),
  url: url.optional(),
  channels: patterns.optional(),
  types: types.optional(),
  enabled: z.boolean().optional(),
  rotateSecret: z.boolean().optional(),
});

function checkUrl(c: AppContext, kind: WebhookKind, value: string): void {
  const problem = webhookUrlProblem(kind, value, new URL(c.req.url).host);
  if (problem) {
    throw new ApiError(400, 'INVALID_BODY', `url: ${problem}`, [{ path: 'url', message: problem }]);
  }
}

function parseId(raw: string | undefined): string {
  if (!raw || !/^wh_[A-Za-z0-9_-]{8,32}$/.test(raw)) throw new ApiError(404, 'NOT_FOUND', 'Webhook not found');
  return raw;
}

webhookRoutes.get('/webhooks', requireAuth('admin'), async (c) => {
  return ok(c, await hub(c.env).listWebhooks());
});

webhookRoutes.post('/webhooks', requireAuth('admin'), async (c) => {
  const parsed = createSchema.safeParse(await readJson(c));
  if (!parsed.success) throw validationError(parsed.error);
  const input = parsed.data;
  checkUrl(c, input.kind, input.url);
  const webhook = await hub(c.env).createWebhook({ ...input, types: input.types ?? null });
  if (!webhook) throw new ApiError(400, 'INVALID_BODY', `At most ${MAX_WEBHOOKS} webhooks; delete unused ones first`);
  return ok(c, webhook, 201);
});

webhookRoutes.get('/webhooks/:id', requireAuth('admin'), async (c) => {
  const webhook = await hub(c.env).getWebhook(parseId(c.req.param('id')));
  if (!webhook) throw new ApiError(404, 'NOT_FOUND', 'Webhook not found');
  return ok(c, webhook);
});

webhookRoutes.patch('/webhooks/:id', requireAuth('admin'), async (c) => {
  const id = parseId(c.req.param('id'));
  const parsed = patchSchema.safeParse(await readJson(c));
  if (!parsed.success) throw validationError(parsed.error);
  const h = hub(c.env);
  const current = await h.getWebhook(id);
  if (!current) throw new ApiError(404, 'NOT_FOUND', 'Webhook not found');
  if (parsed.data.url !== undefined) checkUrl(c, current.kind, parsed.data.url);
  const webhook = await h.updateWebhook(id, parsed.data);
  if (!webhook) throw new ApiError(404, 'NOT_FOUND', 'Webhook not found');
  return ok(c, webhook);
});

webhookRoutes.delete('/webhooks/:id', requireAuth('admin'), async (c) => {
  if (!(await hub(c.env).deleteWebhook(parseId(c.req.param('id'))))) {
    throw new ApiError(404, 'NOT_FOUND', 'Webhook not found');
  }
  return ok(c, { deleted: true });
});

/** Sends a sample message now and reports what the endpoint answered. */
webhookRoutes.post('/webhooks/:id/test', requireAuth('admin'), async (c) => {
  const tested = await hub(c.env).testWebhook(parseId(c.req.param('id')));
  if (!tested) throw new ApiError(404, 'NOT_FOUND', 'Webhook not found');
  const { outcome, httpStatus } = tested.result;
  return ok(c, {
    delivered: outcome.status === 'sent',
    httpStatus,
    detail: outcome.status === 'sent' ? null : outcome.detail,
    webhook: tested.webhook,
  });
});
