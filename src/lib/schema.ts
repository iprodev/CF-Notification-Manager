import { z } from 'zod';

export const CHANNEL_REGEX = /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$|^[a-z0-9]$/;

export const channelParamSchema = z
  .string()
  .regex(CHANNEL_REGEX, 'Channel name must be lowercase alphanumeric with hyphens');

export const notifySchema = z.object({
  channel: channelParamSchema,
  title: z.string().min(1).max(255),
  body: z.string().min(1).max(2000),
  type: z.enum(['info', 'success', 'warning', 'error']).default('info'),
  data: z.record(z.unknown()).optional(),
  ttl: z.number().int().positive().optional(),
});

export const broadcastSchema = z.object({
  channels: z.array(channelParamSchema).optional(),
  title: z.string().min(1).max(255),
  body: z.string().min(1).max(2000),
  type: z.enum(['info', 'success', 'warning', 'error']).default('info'),
  data: z.record(z.unknown()).optional(),
  ttl: z.number().int().positive().optional(),
});

export const patchNotificationSchema = z
  .object({
    title: z.string().min(1).max(255).optional(),
    body: z.string().min(1).max(2000).optional(),
    type: z.enum(['info', 'success', 'warning', 'error']).optional(),
    data: z.record(z.unknown()).nullable().optional(),
  })
  .refine((d) => Object.keys(d).length > 0, { message: 'At least one field must be provided' });

export const createChannelSchema = z.object({
  name: channelParamSchema,
});

export const listQuerySchema = z.object({
  type: z.enum(['info', 'success', 'warning', 'error']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().optional(),
  order: z.enum(['asc', 'desc']).default('desc'),
});
