// OpenAPI 3.1 description of the API. Built into public/openapi.json by scripts/build-docs.mjs.
// test/openapi.test.ts checks that every route in src/index.ts is documented here.

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const errorRef = (name) => ({ $ref: `#/components/responses/${name}` });
const ok = (dataSchema, metaSchema, description = 'OK') => ({
  description,
  content: {
    'application/json': {
      schema: {
        type: 'object',
        required: ['success', 'data'],
        properties: {
          success: { const: true },
          data: dataSchema,
          ...(metaSchema ? { meta: metaSchema } : {}),
        },
      },
    },
  },
});
const jsonBody = (schema, example) => ({
  required: true,
  content: { 'application/json': { schema, ...(example ? { example } : {}) } },
});
const channelParam = {
  name: 'channel',
  in: 'path',
  required: true,
  description: 'Channel name: 1-64 chars, lowercase letters, digits and hyphens.',
  schema: ref('ChannelName'),
};
const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string', maxLength: 64 } };
const idempotencyHeader = {
  name: 'Idempotency-Key',
  in: 'header',
  required: false,
  description:
    'Makes retries safe: the same key with the same body within 24 hours returns the original result (200, header Idempotency-Replayed: true). A different body returns 409.',
  schema: { type: 'string', minLength: 1, maxLength: 128 },
};
const authed = [{ bearer: [] }];
/** Public channels need no token; private ones need a token that can read them. */
const optionalAuth = [{}, { bearer: [] }];
/** `x-scope` names the scope a key needs: read, publish, manage, admin (master key or session only) or any. */
const scoped = (scope) => ({ security: authed, 'x-scope': scope });
const tokenQuery = {
  name: 'token',
  in: 'query',
  required: false,
  description:
    'Alternative to the Authorization header, for clients that cannot set headers (browser WebSockets). ' +
    'Needed only for private channels.',
  schema: { type: 'string', maxLength: 512 },
};
const contentProps = {
  title: { type: 'string', minLength: 1, maxLength: 255 },
  body: {
    type: 'string',
    minLength: 1,
    maxLength: 10000,
    description: 'HTML (sanitized by the server) or plain text when format is "text".',
  },
  format: { type: 'string', enum: ['html', 'text'], default: 'html' },
  type: ref('NotificationType'),
  url: { type: 'string', format: 'uri', maxLength: 2048, description: 'Absolute http(s) link.' },
  data: { type: 'object', additionalProperties: true, description: 'Any JSON object up to 8 KB.' },
  ttl: {
    type: 'integer',
    minimum: 60,
    description: 'Lifetime in seconds. Values above MAX_TTL_SECONDS are lowered to it.',
  },
};

export const spec = {
  openapi: '3.1.0',
  info: {
    title: 'Notification Manager API',
    version: '2.1.0',
    description:
      'Self-hosted notification API on Cloudflare Workers. Publish with an API key; read public channels without one. ' +
      'Private channels and scoped keys (read / publish / manage, limited to channel patterns) control who can do what. ' +
      'Clients should keep in sync with GET /feed and its cursor, waiting meta.pollAfter seconds between calls. ' +
      'Guide: /docs/ — agent summary: /llms.txt',
    license: { name: 'MIT', identifier: 'MIT' },
  },
  servers: [{ url: '/', description: 'The origin serving this document' }],
  tags: [
    {
      name: 'Read',
      description: 'For clients and agents. Public channels need no token; private ones need read access.',
    },
    { name: 'Publish', description: 'Send notifications (authenticated).' },
    { name: 'Manage', description: 'Edit and delete notifications and channels (authenticated).' },
    { name: 'Keys', description: 'Scoped API keys (master API key or panel session only).' },
    { name: 'Auth', description: 'Admin panel sessions.' },
    { name: 'Meta' },
  ],
  security: [],
  paths: {
    '/health': {
      get: {
        tags: ['Meta'],
        operationId: 'health',
        summary: 'Service status and version',
        responses: {
          200: ok({ type: 'object', properties: { status: { const: 'ok' }, version: { type: 'string' } } }),
        },
      },
    },
    '/feed': {
      get: {
        tags: ['Read'],
        operationId: 'feed',
        summary: 'Sync several channels incrementally (recommended for polling)',
        description:
          'Without `since`: newest notifications of the channels (snapshot). With `since`: only changes after that cursor. ' +
          'Apply `cleared`, then `deleted`, then `items`; store `meta.cursor`; wait `meta.pollAfter` seconds before the next call ' +
          '(call again at once while `meta.hasMore` is true). If `meta.reset` is true, discard local data and use `items` as a fresh snapshot.',
        parameters: [
          {
            name: 'channels',
            in: 'query',
            required: true,
            description: 'Comma-separated channel names (1-50).',
            schema: { type: 'string' },
            example: 'my-shop,server-alerts',
          },
          {
            name: 'since',
            in: 'query',
            required: false,
            description: 'meta.cursor from the previous /feed response.',
            schema: { type: 'string', pattern: '^\\d{1,15}$' },
          },
          {
            name: 'limit',
            in: 'query',
            required: false,
            schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
          },
          tokenQuery,
        ],
        security: optionalAuth,
        responses: {
          200: ok(ref('FeedData'), ref('FeedMeta')),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          429: errorRef('RateLimited'),
        },
      },
    },
    '/ws': {
      get: {
        tags: ['Read'],
        operationId: 'realtime',
        summary: 'Real-time updates over WebSocket',
        description:
          'Open with `Upgrade: websocket` (wss://…/ws?channels=a,b&since=<cursor>). The server first sends one or more ' +
          '`{"type":"sync","data":{items,deleted,cleared},"meta":{cursor,hasMore,reset,missing}}` messages (the same pages ' +
          'as GET /feed), then a `{"type":"changes","data":{items,deleted,cleared},"meta":{cursor}}` message whenever ' +
          'something changes. Apply them exactly like /feed and keep the latest `meta.cursor`; reconnect with `since=<cursor>` ' +
          'after a disconnect (exponential backoff). Heartbeat: send the text `ping` (answer: `pong`) every few minutes, or use ' +
          'protocol-level ping frames. One connection costs one request no matter how many messages it receives. ' +
          'Close code 4001 means the token expired or was revoked: get a new one before reconnecting.',
        parameters: [
          {
            name: 'channels',
            in: 'query',
            required: true,
            description: 'Comma-separated channel names (1-50).',
            schema: { type: 'string' },
          },
          {
            name: 'since',
            in: 'query',
            required: false,
            description: 'Last meta.cursor received (from /feed or this socket).',
            schema: { type: 'string', pattern: '^\\d{1,15}$' },
          },
          tokenQuery,
        ],
        security: optionalAuth,
        responses: {
          101: { description: 'Switching Protocols — the WebSocket is open' },
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          426: {
            description: 'Not a WebSocket request',
            content: { 'application/json': { schema: ref('Error') } },
          },
          429: errorRef('RateLimited'),
          503: {
            description: 'Too many open connections; poll /feed instead or retry later',
            content: { 'application/json': { schema: ref('Error') } },
          },
        },
      },
    },
    '/notifications/{channel}': {
      get: {
        tags: ['Read'],
        operationId: 'listNotifications',
        summary: 'List one channel page by page',
        parameters: [
          channelParam,
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
          { name: 'order', in: 'query', schema: { type: 'string', enum: ['desc', 'asc'], default: 'desc' } },
          { name: 'type', in: 'query', schema: ref('NotificationType') },
          {
            name: 'cursor',
            in: 'query',
            description: 'meta.cursor from the previous page. Keep the same order and type.',
            schema: { type: 'string', maxLength: 512 },
          },
          tokenQuery,
        ],
        security: optionalAuth,
        description: 'A private channel you cannot read answers 404, the same as a missing one.',
        responses: {
          200: ok({ type: 'array', items: ref('Notification') }, ref('ListMeta')),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          404: errorRef('NotFound'),
          429: errorRef('RateLimited'),
        },
      },
      delete: {
        tags: ['Manage'],
        operationId: 'clearChannel',
        summary: 'Delete every notification in a channel (the channel stays)',
        ...scoped('manage'),
        parameters: [channelParam],
        responses: {
          200: ok({ type: 'object', properties: { deleted: { type: 'integer' } } }),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
    },
    '/notifications/{channel}/{id}': {
      get: {
        tags: ['Read'],
        operationId: 'getNotification',
        summary: 'Get one notification',
        security: optionalAuth,
        parameters: [channelParam, idParam, tokenQuery],
        responses: {
          200: ok(ref('Notification')),
          401: errorRef('Unauthorized'),
          404: errorRef('NotFound'),
          429: errorRef('RateLimited'),
        },
      },
      patch: {
        tags: ['Manage'],
        operationId: 'updateNotification',
        summary: 'Edit a notification',
        description:
          'Send at least one field. `url` and `data` accept null to remove them. The expiry does not change.',
        ...scoped('publish'),
        parameters: [channelParam, idParam],
        requestBody: jsonBody(ref('PatchRequest'), { title: 'Order shipped', type: 'success' }),
        responses: {
          200: ok(ref('Notification')),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
      delete: {
        tags: ['Manage'],
        operationId: 'deleteNotification',
        summary: 'Delete a notification',
        ...scoped('publish'),
        parameters: [channelParam, idParam],
        responses: {
          200: ok({ type: 'object', properties: { deleted: { const: true } } }),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
    },
    '/notify': {
      post: {
        tags: ['Publish'],
        operationId: 'notify',
        summary: 'Send a notification to one channel',
        description:
          'Creates the channel if needed (with the DEFAULT_CHANNEL_VISIBILITY). HTML bodies are sanitized; `bodyText` is generated.',
        ...scoped('publish'),
        parameters: [idempotencyHeader],
        requestBody: jsonBody(ref('NotifyRequest'), {
          channel: 'my-shop',
          title: 'New order',
          body: 'Order #1042 was placed',
          format: 'text',
          type: 'success',
          data: { orderId: 1042 },
        }),
        responses: {
          201: ok(ref('Notification'), undefined, 'Created'),
          200: ok(ref('Notification'), undefined, 'Replayed by Idempotency-Key'),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          409: errorRef('Conflict'),
          413: errorRef('TooLarge'),
        },
      },
    },
    '/broadcast': {
      post: {
        tags: ['Publish'],
        operationId: 'broadcast',
        summary: 'Send the same notification to several channels',
        description:
          'Give either `channels` (1-50, duplicates ignored) or `all: true` (every existing channel the caller may publish to).',
        ...scoped('publish'),
        parameters: [idempotencyHeader],
        requestBody: jsonBody(ref('BroadcastRequest'), {
          channels: ['shop-a', 'shop-b'],
          title: 'Maintenance tonight',
          body: 'Downtime 02:00-02:30 UTC',
          type: 'warning',
        }),
        responses: {
          200: ok(ref('BroadcastResult')),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          409: errorRef('Conflict'),
        },
      },
    },
    '/channels': {
      get: {
        tags: ['Manage'],
        operationId: 'listChannels',
        summary: 'List channels with counts',
        description: 'A scoped key sees only the channels its patterns match.',
        ...scoped('manage'),
        responses: {
          200: ok({ type: 'array', items: ref('Channel') }),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
        },
      },
      post: {
        tags: ['Manage'],
        operationId: 'createChannel',
        summary: 'Create a channel (idempotent)',
        description:
          'An existing channel is returned unchanged; use PATCH /channels/{channel} to change its visibility.',
        ...scoped('manage'),
        requestBody: jsonBody(
          {
            type: 'object',
            required: ['name'],
            additionalProperties: false,
            properties: {
              name: ref('ChannelName'),
              visibility: { ...ref('Visibility'), description: 'Defaults to DEFAULT_CHANNEL_VISIBILITY.' },
            },
          },
          { name: 'my-shop', visibility: 'private' },
        ),
        responses: {
          201: ok(ref('Channel'), { type: 'object', properties: { created: { const: true } } }, 'Created'),
          200: ok(ref('Channel'), { type: 'object', properties: { created: { const: false } } }, 'Already existed'),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
        },
      },
    },
    '/channels/{channel}/stats': {
      get: {
        tags: ['Manage'],
        operationId: 'channelStats',
        summary: 'Active notification counts for one channel',
        ...scoped('manage'),
        parameters: [channelParam],
        responses: {
          200: ok({
            allOf: [
              { type: 'object', properties: { channel: { type: 'string' }, visibility: ref('Visibility') } },
              ref('ChannelStats'),
            ],
          }),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
    },
    '/channels/{channel}': {
      patch: {
        tags: ['Manage'],
        operationId: 'setChannelVisibility',
        summary: 'Make a channel public or private',
        description:
          'Making a channel private immediately stops it reaching readers without access: open WebSockets get a ' +
          '`cleared` entry with reason `access_revoked`, and /feed lists it in `meta.missing`.',
        ...scoped('manage'),
        parameters: [channelParam],
        requestBody: jsonBody(
          {
            type: 'object',
            required: ['visibility'],
            additionalProperties: false,
            properties: { visibility: ref('Visibility') },
          },
          { visibility: 'private' },
        ),
        responses: {
          200: ok(ref('Channel')),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
      delete: {
        tags: ['Manage'],
        operationId: 'deleteChannel',
        summary: 'Delete a channel and all of its notifications',
        ...scoped('manage'),
        parameters: [channelParam],
        responses: {
          200: ok({
            type: 'object',
            properties: { deleted: { const: true }, notificationsRemoved: { type: 'integer' } },
          }),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
    },
    '/keys': {
      get: {
        tags: ['Keys'],
        operationId: 'listKeys',
        summary: 'List scoped API keys (tokens are never returned again)',
        ...scoped('admin'),
        responses: {
          200: ok({ type: 'array', items: ref('ApiKey') }),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
        },
      },
      post: {
        tags: ['Keys'],
        operationId: 'createKey',
        summary: 'Create a scoped API key',
        description:
          'Returns the token (starts with `nmk_`) once; only its hash is stored. Give apps a key with only the `read` ' +
          'scope and keep publish/manage keys on servers.',
        ...scoped('admin'),
        requestBody: jsonBody(ref('CreateKeyRequest'), {
          name: 'Android app',
          scopes: ['read'],
          channels: ['user-*'],
          expiresInDays: 365,
        }),
        responses: {
          201: ok(
            {
              type: 'object',
              properties: { key: ref('ApiKey'), token: { type: 'string', description: 'Shown only once.' } },
            },
            undefined,
            'Created',
          ),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
        },
      },
    },
    '/keys/{id}': {
      delete: {
        tags: ['Keys'],
        operationId: 'revokeKey',
        summary: 'Revoke a key',
        description:
          'Reads and open WebSockets stop at once. Writes on other Worker instances may keep working for up to 60 seconds.',
        ...scoped('admin'),
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^key_' } }],
        responses: {
          200: ok(ref('ApiKey')),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
    },
    '/auth/login': {
      post: {
        tags: ['Auth'],
        operationId: 'login',
        summary: 'Exchange panel credentials for a session token',
        description: '5 failed attempts from one IP within 15 minutes lock that IP for 15 minutes (429).',
        requestBody: jsonBody(
          {
            type: 'object',
            required: ['username', 'password'],
            properties: { username: { type: 'string' }, password: { type: 'string' } },
          },
          { username: 'admin', password: 'your-password' },
        ),
        responses: {
          200: ok({
            type: 'object',
            properties: {
              token: { type: 'string', description: 'Starts with nms_. Send as Authorization: Bearer <token>.' },
              expiresAt: { type: 'integer', description: 'Unix ms' },
            },
          }),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          429: errorRef('RateLimited'),
          503: errorRef('NotConfigured'),
        },
      },
    },
    '/auth/logout': {
      post: {
        tags: ['Auth'],
        operationId: 'logout',
        summary: 'Revoke the current session token',
        ...scoped('any'),
        responses: {
          200: ok({ type: 'object', properties: { loggedOut: { type: 'boolean' } } }),
          401: errorRef('Unauthorized'),
        },
      },
    },
    '/auth/session': {
      get: {
        tags: ['Auth'],
        operationId: 'session',
        summary: 'Describe the current credentials',
        description: 'Works with any valid token, so apps can check what their key may do.',
        ...scoped('any'),
        responses: {
          200: ok({
            type: 'object',
            properties: {
              via: { type: 'string', enum: ['api_key', 'session', 'key'] },
              admin: { type: 'boolean', description: 'True for the master API key and panel sessions.' },
              keyId: { type: 'string' },
              name: { type: 'string' },
              scopes: { type: 'array', items: ref('Scope') },
              channels: { type: 'array', items: { type: 'string' } },
              expiresAt: { type: ['integer', 'null'] },
            },
          }),
          401: errorRef('Unauthorized'),
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearer: {
        type: 'http',
        scheme: 'bearer',
        description:
          'The deployment API_KEY (everything), a session token from POST /auth/login (everything), or a scoped key ' +
          'from POST /keys (only its scopes and channel patterns).',
      },
    },
    schemas: {
      ChannelName: { type: 'string', pattern: '^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$', example: 'my-shop' },
      Visibility: {
        type: 'string',
        enum: ['public', 'private'],
        description: 'Private channels can only be read with a token that has read access to them.',
      },
      Scope: {
        type: 'string',
        enum: ['read', 'publish', 'manage'],
        description:
          'read: read private channels. publish: send, edit and delete notifications. manage: list, create, ' +
          'clear and delete channels, change visibility (and read).',
      },
      ChannelPattern: {
        type: 'string',
        pattern: '^(\\*|[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?|[a-z0-9][a-z0-9-]{0,62}\\*)$',
        description: 'A channel name, a prefix ending in * (user-* matches user-42), or * for every channel.',
      },
      ApiKey: {
        type: 'object',
        properties: {
          id: { type: 'string', example: 'key_Ab3dEf9h' },
          name: { type: 'string' },
          hint: { type: 'string', description: 'Last 4 characters of the token.' },
          scopes: { type: 'array', items: ref('Scope') },
          channels: { type: 'array', items: ref('ChannelPattern') },
          createdAt: { type: 'integer' },
          expiresAt: { type: ['integer', 'null'] },
          lastUsedAt: { type: ['integer', 'null'], description: 'Updated at most once an hour.' },
          revokedAt: { type: ['integer', 'null'] },
        },
      },
      CreateKeyRequest: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'scopes', 'channels'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 100 },
          scopes: { type: 'array', items: ref('Scope'), minItems: 1 },
          channels: { type: 'array', items: ref('ChannelPattern'), minItems: 1, maxItems: 50 },
          expiresInDays: {
            type: 'integer',
            minimum: 1,
            maximum: 3650,
            description: 'Omit for a key that never expires.',
          },
        },
      },
      NotificationType: { type: 'string', enum: ['info', 'success', 'warning', 'error'], default: 'info' },
      Notification: {
        type: 'object',
        required: ['id', 'channel', 'title', 'body', 'bodyText', 'type', 'createdAt', 'updatedAt', 'expiresAt'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          channel: ref('ChannelName'),
          title: { type: 'string' },
          body: { type: 'string', description: 'Sanitized HTML.' },
          bodyText: { type: 'string', description: 'Plain-text version of body.' },
          type: ref('NotificationType'),
          url: { type: 'string', format: 'uri' },
          data: { type: 'object', additionalProperties: true },
          createdAt: { type: 'integer', description: 'Unix ms' },
          updatedAt: { type: 'integer', description: 'Unix ms' },
          expiresAt: { type: 'integer', description: 'Unix ms' },
        },
      },
      ChannelStats: {
        type: 'object',
        properties: {
          total: { type: 'integer' },
          byType: {
            type: 'object',
            properties: {
              info: { type: 'integer' },
              success: { type: 'integer' },
              warning: { type: 'integer' },
              error: { type: 'integer' },
            },
          },
        },
      },
      Channel: {
        type: 'object',
        properties: {
          name: ref('ChannelName'),
          visibility: ref('Visibility'),
          createdAt: { type: 'integer' },
          totalSent: { type: 'integer' },
          lastActivityAt: { type: ['integer', 'null'] },
          stats: ref('ChannelStats'),
        },
      },
      NotifyRequest: {
        type: 'object',
        additionalProperties: false,
        required: ['channel', 'title', 'body'],
        properties: { channel: ref('ChannelName'), ...contentProps },
      },
      BroadcastRequest: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'body'],
        properties: {
          channels: { type: 'array', items: ref('ChannelName'), minItems: 1, maxItems: 50 },
          all: { const: true, description: 'Send to every existing channel. Use instead of channels.' },
          ...contentProps,
        },
        oneOf: [{ required: ['channels'] }, { required: ['all'] }],
      },
      BroadcastResult: {
        type: 'object',
        properties: {
          sent: { type: 'integer' },
          channels: { type: 'array', items: { type: 'string' } },
          notifications: {
            type: 'array',
            items: { type: 'object', properties: { channel: { type: 'string' }, id: { type: 'string' } } },
          },
        },
      },
      PatchRequest: {
        type: 'object',
        additionalProperties: false,
        minProperties: 1,
        properties: {
          title: contentProps.title,
          body: contentProps.body,
          format: contentProps.format,
          type: ref('NotificationType'),
          url: { type: ['string', 'null'], format: 'uri' },
          data: { type: ['object', 'null'], additionalProperties: true },
        },
      },
      FeedData: {
        type: 'object',
        properties: {
          items: { type: 'array', items: ref('Notification'), description: 'Created or edited since the cursor.' },
          deleted: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                channel: { type: 'string' },
                id: { type: 'string' },
                reason: { type: 'string', enum: ['deleted', 'expired', 'evicted'] },
              },
            },
          },
          cleared: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                channel: { type: 'string' },
                reason: {
                  type: 'string',
                  enum: ['cleared', 'channel_deleted', 'access_revoked'],
                  description: 'access_revoked: the channel became private (or your key lost access); drop its items.',
                },
              },
            },
          },
        },
      },
      FeedMeta: {
        type: 'object',
        properties: {
          cursor: { type: 'string', description: 'Pass as `since` next time.' },
          hasMore: { type: 'boolean' },
          reset: { type: 'boolean', description: 'Discard local data; items is a fresh snapshot.' },
          missing: {
            type: 'array',
            items: { type: 'string' },
            description: 'Requested channels that do not exist or that your token cannot read.',
          },
          pollAfter: { type: 'integer', description: 'Seconds to wait before the next call.' },
        },
      },
      ListMeta: {
        type: 'object',
        properties: {
          count: { type: 'integer' },
          cursor: { type: 'string', description: 'Absent on the last page.' },
          hasMore: { type: 'boolean' },
        },
      },
      Error: {
        type: 'object',
        required: ['success', 'error'],
        properties: {
          success: { const: false },
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: {
                type: 'string',
                enum: [
                  'INVALID_BODY',
                  'INVALID_CHANNEL',
                  'INVALID_QUERY',
                  'INVALID_CURSOR',
                  'NOT_FOUND',
                  'METHOD_NOT_ALLOWED',
                  'UNAUTHORIZED',
                  'FORBIDDEN',
                  'RATE_LIMITED',
                  'NOT_CONFIGURED',
                  'PAYLOAD_TOO_LARGE',
                  'UNSUPPORTED_MEDIA_TYPE',
                  'IDEMPOTENCY_CONFLICT',
                  'UPGRADE_REQUIRED',
                  'UNAVAILABLE',
                  'INTERNAL_ERROR',
                ],
              },
              message: { type: 'string' },
              details: {
                type: 'array',
                items: { type: 'object', properties: { path: { type: 'string' }, message: { type: 'string' } } },
              },
            },
          },
        },
      },
    },
    responses: {
      BadRequest: { description: 'Validation failed', content: { 'application/json': { schema: ref('Error') } } },
      Unauthorized: {
        description: 'Missing, invalid, expired or revoked token',
        content: { 'application/json': { schema: ref('Error') } },
      },
      Forbidden: {
        description: 'The key lacks the scope or channel access this needs',
        content: { 'application/json': { schema: ref('Error') } },
      },
      NotFound: { description: 'Not found', content: { 'application/json': { schema: ref('Error') } } },
      Conflict: {
        description: 'Idempotency-Key reused with a different body',
        content: { 'application/json': { schema: ref('Error') } },
      },
      TooLarge: { description: 'Body larger than 64 KB', content: { 'application/json': { schema: ref('Error') } } },
      NotConfigured: { description: 'Panel login disabled', content: { 'application/json': { schema: ref('Error') } } },
      RateLimited: {
        description: 'Too many requests',
        headers: { 'Retry-After': { schema: { type: 'integer' }, description: 'Seconds to wait.' } },
        content: { 'application/json': { schema: ref('Error') } },
      },
    },
  },
};

export default spec;
