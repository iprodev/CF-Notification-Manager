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

export const notifySchema = z.strictObject({ channel: channelName, ...content });

export const broadcastSchema = z
  .strictObject({
    channels: z.array(channelName).min(1).max(MAX_BROADCAST_CHANNELS).optional(),
    all: z.literal(true).optional(),
    ...content,
  })
  .refine((v) => (v.channels !== undefined) !== (v.all === true), {
    message: 'provide either "channels" (1-50 names) or "all": true, not both',
    path: ['channels'],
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
