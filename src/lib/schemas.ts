import { z } from 'zod';
import { NOTIFICATION_TYPES } from '../types';

export const CHANNEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const MAX_TITLE = 255;
export const MAX_BODY = 10_000;
export const MAX_DATA_BYTES = 8 * 1024;
export const MAX_URL = 2048;
export const MAX_BROADCAST_CHANNELS = 50;
export const MAX_FEED_CHANNELS = 50;

export const channelName = z
  .string()
  .regex(
    CHANNEL_REGEX,
    'must be 1-64 chars: lowercase letters, digits and hyphens, not starting or ending with a hyphen',
  );

const notificationType = z.enum(NOTIFICATION_TYPES);

const dataObject = z
  .record(z.string(), z.unknown())
  .refine((v) => new TextEncoder().encode(JSON.stringify(v)).byteLength <= MAX_DATA_BYTES, {
    message: `must be at most ${MAX_DATA_BYTES} bytes when serialized as JSON`,
  });

const linkUrl = z.url({ protocol: /^https?$/, message: 'must be an absolute http(s) URL' }).max(MAX_URL);

const ttl = z.number().int().min(60, 'must be at least 60 seconds');

const content = {
  title: z.string().trim().min(1).max(MAX_TITLE),
  body: z.string().min(1).max(MAX_BODY),
  format: z.enum(['html', 'text']).default('html'),
  type: notificationType.default('info'),
  url: linkUrl.optional(),
  data: dataObject.optional(),
  ttl: ttl.optional(),
};

export const templateName = channelName;
export const VAR_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Content that may come from a template: title and body become optional. */
const templatedContent = {
  title: content.title.optional(),
  body: content.body.optional(),
  format: z.enum(['html', 'text']).optional(),
  type: notificationType.optional(),
  url: linkUrl.optional(),
  data: dataObject.optional(),
  ttl: ttl.optional(),
  template: templateName.optional(),
  vars: z
    .record(
      z.string().regex(VAR_NAME_REGEX, 'variable names use letters, digits and _'),
      z.union([z.string().max(2000), z.number(), z.boolean()]),
    )
    .refine((v) => Object.keys(v).length <= 50, { message: 'at most 50 variables' })
    .optional(),
};

export type ContentFields = {
  title?: string;
  body?: string;
  format?: 'html' | 'text';
  type?: (typeof NOTIFICATION_TYPES)[number];
  url?: string;
  data?: Record<string, unknown>;
  ttl?: number;
  template?: string;
  vars?: Record<string, string | number | boolean>;
};

const titleAndBody = (v: ContentFields, ctx: z.RefinementCtx) => {
  if (v.template) return;
  if (v.title === undefined)
    ctx.addIssue({ code: 'custom', path: ['title'], message: 'required unless "template" is given' });
  if (v.body === undefined)
    ctx.addIssue({ code: 'custom', path: ['body'], message: 'required unless "template" is given' });
};

const oneTarget = (v: { channel?: string; channels?: string[]; all?: true }, ctx: z.RefinementCtx) => {
  const given = [v.channel !== undefined, v.channels !== undefined, v.all === true].filter(Boolean).length;
  if (given !== 1) {
    ctx.addIssue({
      code: 'custom',
      path: ['channels'],
      message: 'provide exactly one of "channel", "channels" (1-50 names) or "all": true',
    });
  }
};

export const notifySchema = z.strictObject({ channel: channelName, ...templatedContent }).superRefine(titleAndBody);

export const broadcastSchema = z
  .strictObject({
    channels: z.array(channelName).min(1).max(MAX_BROADCAST_CHANNELS).optional(),
    all: z.literal(true).optional(),
    ...templatedContent,
  })
  .refine((v) => (v.channels !== undefined) !== (v.all === true), {
    message: 'provide either "channels" (1-50 names) or "all": true, not both',
    path: ['channels'],
  })
  .superRefine(titleAndBody);

const sendAt = z.union([z.number().int().min(0), z.iso.datetime({ offset: true }).transform((s) => Date.parse(s))]);

export const repeatSchema = z.strictObject({
  every: z.enum(['hour', 'day', 'week', 'month']),
  interval: z.number().int().min(1).max(1000).default(1),
  timezone: z.string().max(64).default('UTC'),
  count: z.number().int().min(1).max(100_000).optional(),
  until: sendAt.optional(),
});

export const scheduleSchema = z
  .strictObject({
    channel: channelName.optional(),
    channels: z.array(channelName).min(1).max(MAX_BROADCAST_CHANNELS).optional(),
    all: z.literal(true).optional(),
    ...templatedContent,
    sendAt,
    repeat: repeatSchema.optional(),
  })
  .superRefine(oneTarget)
  .superRefine(titleAndBody);

export const templateSchema = z.strictObject({
  description: z.string().max(500).optional(),
  title: z.string().trim().min(1).max(MAX_TITLE),
  body: z.string().min(1).max(MAX_BODY),
  format: z.enum(['html', 'text']).default('html'),
  type: notificationType.default('info'),
  url: z
    .string()
    .max(MAX_URL)
    .regex(/^https?:\/\//, 'must start with http:// or https:// (placeholders are allowed after that)')
    .optional(),
  data: dataObject.optional(),
  ttl: ttl.optional(),
});

export const patchSchema = z
  .strictObject({
    title: content.title.optional(),
    body: content.body.optional(),
    format: z.enum(['html', 'text']).optional(),
    type: notificationType.optional(),
    url: linkUrl.nullable().optional(),
    data: dataObject.nullable().optional(),
  })
  .refine((v) => Object.keys(v).some((k) => k !== 'format'), { message: 'at least one field must be provided' });

export const createChannelSchema = z.strictObject({
  name: channelName,
  visibility: z.enum(['public', 'private']).optional(),
});

export const loginSchema = z.object({
  username: z.string().max(256),
  password: z.string().max(1024),
});

export const listQuerySchema = z.object({
  type: notificationType.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  order: z.enum(['asc', 'desc']).default('desc'),
  cursor: z.string().max(512).optional(),
});

export const feedQuerySchema = z.object({
  channels: z
    .string()
    .transform((s) => [
      ...new Set(
        s
          .split(',')
          .map((c) => c.trim())
          .filter(Boolean),
      ),
    ])
    .pipe(z.array(channelName).min(1).max(MAX_FEED_CHANNELS)),
  since: z
    .string()
    .regex(/^\d{1,15}$/, 'must be the numeric meta.cursor from a previous /feed response')
    .transform(Number)
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const idSchema = z.string().min(1).max(64);
export const idempotencyKeySchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\x21-\x7e]+$/, 'must be printable ASCII');
