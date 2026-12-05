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
const templateProps = {
  template: { ...{ $ref: '#/components/schemas/ChannelName' }, description: 'Name of a template to fill in.' },
  vars: {
    type: 'object',
    additionalProperties: { type: ['string', 'number', 'boolean'] },
    maxProperties: 50,
    description:
      'Values for {{placeholders}} in the template (or in title, body and url). HTML-escaped in HTML bodies, URL-encoded in url.',
  },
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
    version: '2.4.1',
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
    { name: 'Push', description: 'Web Push (browsers, also on phones), FCM (native apps) and Telegram delivery.' },
    { name: 'Templates', description: 'Reusable notification content with {{variables}}.' },
    { name: 'Scheduled', description: 'Notifications sent later, once or on a repeating schedule.' },
    {
      name: 'Delivery',
      description: 'Delivery reports per notification, and opens reported by apps, service workers and inboxes.',
    },
    { name: 'Webhooks', description: 'New notifications posted to Discord, Slack or any HTTPS endpoint (owner only).' },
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
    '/notifications/{channel}/{id}/delivery': {
      get: {
        tags: ['Delivery'],
        operationId: 'getDelivery',
        summary: 'Delivery report of a notification',
        description:
          'Messages sent, failed, removed (device gone) and waiting for a retry per transport, and the opens reported. ' +
          'Available while the notification exists.',
        ...scoped('publish'),
        parameters: [channelParam, idParam],
        responses: {
          200: ok(ref('DeliveryReport')),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
    },
    '/notifications/{channel}/{id}/opened': {
      post: {
        tags: ['Delivery'],
        operationId: 'reportOpened',
        summary: 'Report that a notification was opened',
        description:
          'Call it when a user opens or taps a notification. The service worker (push-sw.js) does it for Web Push. ' +
          'Any origin may call it; it is rate limited per IP. Private channels need a token that can read them. ' +
          'The body is optional.',
        security: optionalAuth,
        parameters: [channelParam, idParam, tokenQuery],
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  source: {
                    type: 'string',
                    enum: ['webpush', 'fcm', 'inbox'],
                    default: 'inbox',
                    description:
                      'webpush: a browser notification; fcm: a native app notification; inbox: a list in your UI.',
                  },
                },
              },
              example: { source: 'fcm' },
            },
          },
        },
        responses: {
          200: ok({ type: 'object', properties: { recorded: { const: true } } }),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          404: errorRef('NotFound'),
          429: errorRef('RateLimited'),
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
    '/push/config': {
      get: {
        tags: ['Push'],
        operationId: 'pushConfig',
        summary: 'What a page needs to subscribe: the VAPID public key and the Telegram bot',
        description:
          'Pass `webPush.publicKey` as `applicationServerKey` to `pushManager.subscribe()`. The key pair is created ' +
          'automatically on first use.',
        responses: {
          200: ok({
            type: 'object',
            properties: {
              webPush: { type: 'object', properties: { publicKey: { type: 'string', description: 'base64url' } } },
              fcm: { type: 'object', properties: { enabled: { type: 'boolean' } } },
              telegram: {
                type: 'object',
                properties: {
                  enabled: { type: 'boolean' },
                  botUsername: { type: ['string', 'null'] },
                  link: { type: ['string', 'null'], description: 'https://t.me/<bot>' },
                },
              },
            },
          }),
          429: errorRef('RateLimited'),
        },
      },
    },
    '/push/subscriptions': {
      post: {
        tags: ['Push'],
        operationId: 'subscribePush',
        summary: 'Subscribe a browser to channels (replaces its previous list)',
        description:
          'Send the browser `PushSubscription` (its `toJSON()`) and 1-50 channels. Public channels need no token. ' +
          'Private channels need a token with read access; access is checked again at every delivery. ' +
          '`meta.missing` lists channels that do not exist (yet) or that the token cannot read. Any origin may call this.',
        security: optionalAuth,
        requestBody: jsonBody(
          {
            type: 'object',
            required: ['subscription', 'channels'],
            additionalProperties: false,
            properties: {
              subscription: {
                type: 'object',
                required: ['endpoint', 'keys'],
                properties: {
                  endpoint: { type: 'string', format: 'uri', description: 'Must be a known push service.' },
                  keys: {
                    type: 'object',
                    required: ['p256dh', 'auth'],
                    properties: { p256dh: { type: 'string' }, auth: { type: 'string' } },
                  },
                },
              },
              channels: { type: 'array', items: ref('ChannelName'), minItems: 1, maxItems: 50 },
            },
          },
          {
            subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/…', keys: { p256dh: 'B…', auth: '…' } },
            channels: ['my-shop'],
          },
        ),
        responses: {
          201: ok(
            {
              type: 'object',
              properties: { id: { type: 'string' }, channels: { type: 'array', items: { type: 'string' } } },
            },
            { type: 'object', properties: { missing: { type: 'array', items: { type: 'string' } } } },
            'Subscribed',
          ),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          429: errorRef('RateLimited'),
          503: {
            description: 'MAX_PUSH_SUBSCRIPTIONS reached',
            content: { 'application/json': { schema: ref('Error') } },
          },
        },
      },
    },
    '/push/unsubscribe': {
      post: {
        tags: ['Push'],
        operationId: 'unsubscribePush',
        summary: 'Remove a browser subscription',
        description: 'The endpoint URL is secret, so it is the only proof needed. Any origin may call this.',
        requestBody: jsonBody(
          {
            type: 'object',
            required: ['endpoint'],
            additionalProperties: false,
            properties: { endpoint: { type: 'string' } },
          },
          { endpoint: 'https://fcm.googleapis.com/fcm/send/…' },
        ),
        responses: {
          200: ok({ type: 'object', properties: { unsubscribed: { type: 'boolean' } } }),
          400: errorRef('BadRequest'),
          429: errorRef('RateLimited'),
        },
      },
    },
    '/push/devices': {
      post: {
        tags: ['Push'],
        operationId: 'registerDevice',
        summary: 'Register a native app (FCM token) for channels',
        description:
          'For Android, iOS and Flutter apps using Firebase Cloud Messaging. Send the registration token after ' +
          "every app start and on token refresh; it replaces the device's channel list. Same access rules as " +
          'browsers: private channels need a token with read access. Needs the FCM_SERVICE_ACCOUNT secret.',
        security: optionalAuth,
        requestBody: jsonBody(
          {
            type: 'object',
            required: ['token', 'platform', 'channels'],
            additionalProperties: false,
            properties: {
              token: { type: 'string', description: 'FCM registration token.' },
              platform: { type: 'string', enum: ['android', 'ios', 'web'] },
              channels: { type: 'array', items: ref('ChannelName'), minItems: 1, maxItems: 50 },
            },
          },
          { token: 'fGx…:APA91b…', platform: 'android', channels: ['my-shop'] },
        ),
        responses: {
          201: ok(
            {
              type: 'object',
              properties: { id: { type: 'string' }, channels: { type: 'array', items: { type: 'string' } } },
            },
            { type: 'object', properties: { missing: { type: 'array', items: { type: 'string' } } } },
            'Registered',
          ),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          429: errorRef('RateLimited'),
          503: errorRef('NotConfigured'),
        },
      },
    },
    '/push/devices/unregister': {
      post: {
        tags: ['Push'],
        operationId: 'unregisterDevice',
        summary: 'Remove a native app registration',
        requestBody: jsonBody(
          {
            type: 'object',
            required: ['token'],
            additionalProperties: false,
            properties: { token: { type: 'string' } },
          },
          { token: 'fGx…:APA91b…' },
        ),
        responses: {
          200: ok({ type: 'object', properties: { unregistered: { type: 'boolean' } } }),
          400: errorRef('BadRequest'),
          429: errorRef('RateLimited'),
        },
      },
    },
    '/templates': {
      get: {
        tags: ['Templates'],
        operationId: 'listTemplates',
        summary: 'List templates',
        ...scoped('publish'),
        responses: {
          200: ok({ type: 'array', items: ref('Template') }),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
        },
      },
    },
    '/templates/{name}': {
      get: {
        tags: ['Templates'],
        operationId: 'getTemplate',
        summary: 'Get a template and the variables it uses',
        ...scoped('publish'),
        parameters: [{ name: 'name', in: 'path', required: true, schema: ref('ChannelName') }],
        responses: {
          200: ok(ref('Template')),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
      put: {
        tags: ['Templates'],
        operationId: 'putTemplate',
        summary: 'Create or replace a template',
        description:
          'Placeholders: {{name}} or {{name|fallback}}, in title, body and url. Templates are shared by all channels, ' +
          'so a scoped key needs the manage scope for "*". Changes reach every Worker instance within 30 seconds.',
        ...scoped('manage'),
        parameters: [{ name: 'name', in: 'path', required: true, schema: ref('ChannelName') }],
        requestBody: jsonBody(ref('TemplateRequest'), {
          title: 'Order {{orderId}} shipped',
          body: 'Hi {{name|there}}, your order is on its way.',
          format: 'text',
          type: 'success',
          url: 'https://shop.example/orders/{{orderId}}',
        }),
        responses: {
          201: ok(ref('Template'), { type: 'object', properties: { created: { const: true } } }, 'Created'),
          200: ok(ref('Template'), { type: 'object', properties: { created: { const: false } } }, 'Replaced'),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
        },
      },
      delete: {
        tags: ['Templates'],
        operationId: 'deleteTemplate',
        summary: 'Delete a template',
        ...scoped('manage'),
        parameters: [{ name: 'name', in: 'path', required: true, schema: ref('ChannelName') }],
        responses: {
          200: ok({ type: 'object', properties: { deleted: { const: true } } }),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
    },
    '/scheduled': {
      post: {
        tags: ['Scheduled'],
        operationId: 'schedule',
        summary: 'Send a notification later, once or repeatedly',
        description:
          'Content is prepared (and templates filled in) now; it is published at sendAt and then at every repeat. ' +
          'The creating key is checked at every send: a revoked key cancels its schedules. Accepts Idempotency-Key.',
        ...scoped('publish'),
        parameters: [idempotencyHeader],
        requestBody: jsonBody(ref('ScheduleRequest'), {
          channel: 'team',
          title: 'Stand-up in 10 minutes',
          body: 'Daily stand-up at 09:30',
          format: 'text',
          sendAt: '2026-12-07T09:20:00+01:00',
          repeat: { every: 'week', timezone: 'Europe/Stockholm', count: 52 },
        }),
        responses: {
          201: ok(ref('Scheduled'), undefined, 'Scheduled'),
          200: ok(ref('Scheduled'), undefined, 'Replayed by Idempotency-Key'),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          409: errorRef('Conflict'),
        },
      },
      get: {
        tags: ['Scheduled'],
        operationId: 'listScheduled',
        summary: 'Pending scheduled notifications, next first',
        description: 'A scoped key sees the ones it created and those whose channels it may all publish to.',
        ...scoped('publish'),
        responses: {
          200: ok({ type: 'array', items: ref('Scheduled') }),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
        },
      },
    },
    '/scheduled/{id}': {
      get: {
        tags: ['Scheduled'],
        operationId: 'getScheduled',
        summary: 'One scheduled notification',
        ...scoped('publish'),
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: ok(ref('Scheduled')),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
      delete: {
        tags: ['Scheduled'],
        operationId: 'cancelScheduled',
        summary: 'Cancel a scheduled notification (and its repeats)',
        ...scoped('publish'),
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: ok({ type: 'object', properties: { deleted: { const: true } } }),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
    },
    '/push/stats': {
      get: {
        tags: ['Push'],
        operationId: 'pushStats',
        summary: 'Subscriber counts and pending deliveries',
        ...scoped('admin'),
        responses: { 200: ok(ref('PushStats')), 401: errorRef('Unauthorized'), 403: errorRef('Forbidden') },
      },
    },
    '/telegram': {
      get: {
        tags: ['Push'],
        operationId: 'telegramStatus',
        summary: 'Telegram bot status and every chat subscription',
        ...scoped('admin'),
        responses: {
          200: ok({
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              botUsername: { type: ['string', 'null'] },
              subscriptions: { type: 'array', items: ref('TelegramSubscription') },
            },
          }),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
        },
      },
    },
    '/telegram/setup': {
      post: {
        tags: ['Push'],
        operationId: 'telegramSetup',
        summary: 'Connect the bot: set its webhook and command menu',
        description: 'Needs the TELEGRAM_BOT_TOKEN secret. Run it once after setting or changing the token.',
        ...scoped('admin'),
        responses: {
          200: ok({
            type: 'object',
            properties: { botUsername: { type: 'string' }, webhookUrl: { type: 'string' }, link: { type: 'string' } },
          }),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          503: errorRef('NotConfigured'),
        },
      },
    },
    '/telegram/subscriptions': {
      post: {
        tags: ['Push'],
        operationId: 'telegramLink',
        summary: 'Send a channel to a Telegram chat',
        description:
          'The chat can be a group or channel the bot was added to, or a person who started the bot. `chatId` is ' +
          'numeric (send /id to the bot to see it) or `@channelusername`. Private channels may be linked too.',
        ...scoped('manage'),
        requestBody: jsonBody(
          {
            type: 'object',
            required: ['channel', 'chatId'],
            additionalProperties: false,
            properties: { channel: ref('ChannelName'), chatId: { type: ['string', 'integer'] } },
          },
          { channel: 'server-alerts', chatId: '-1001234567890' },
        ),
        responses: {
          201: ok(ref('TelegramLink'), undefined, 'Linked'),
          200: ok(ref('TelegramLink'), undefined, 'Already linked'),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          503: errorRef('NotConfigured'),
        },
      },
    },
    '/telegram/subscriptions/{channel}/{chatId}': {
      delete: {
        tags: ['Push'],
        operationId: 'telegramUnlink',
        summary: 'Stop sending a channel to a chat',
        ...scoped('manage'),
        parameters: [channelParam, { name: 'chatId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: ok({ type: 'object', properties: { deleted: { const: true } } }),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
    },
    '/telegram/webhook': {
      post: {
        tags: ['Push'],
        operationId: 'telegramWebhook',
        summary: 'Updates from Telegram (set up by POST /telegram/setup)',
        description:
          'Only Telegram calls this. Chats use the bot commands /subscribe, /unsubscribe, /list, /stop and /id; ' +
          'in groups only administrators can change subscriptions. Bot subscriptions are limited to public channels.',
        security: [{ telegramSecret: [] }],
        'x-scope': 'webhook',
        responses: {
          200: { description: 'Handled (may contain a Bot API method call)' },
          401: errorRef('Unauthorized'),
        },
      },
    },
    '/webhooks': {
      get: {
        tags: ['Webhooks'],
        operationId: 'listWebhooks',
        summary: 'List webhooks',
        ...scoped('admin'),
        responses: {
          200: ok({ type: 'array', items: ref('Webhook') }),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
        },
      },
      post: {
        tags: ['Webhooks'],
        operationId: 'createWebhook',
        summary: 'Add a webhook',
        description:
          'Every new notification on a matching channel (and type) is posted to the URL. Discord and Slack get a formatted ' +
          'message; json gets the whole notification, signed with the returned secret (see Webhook.secret). ' +
          'Rate limits (429) and server errors are retried; a deleted webhook (404/410) or 20 rejected messages in a row ' +
          'turn it off.',
        ...scoped('admin'),
        requestBody: jsonBody(ref('WebhookRequest'), {
          name: 'Team alerts',
          kind: 'discord',
          url: 'https://discord.com/api/webhooks/123456789012345678/xxxxxxxx',
          channels: ['shop-*'],
          types: ['warning', 'error'],
        }),
        responses: {
          201: ok(ref('Webhook'), undefined, 'Created'),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
        },
      },
    },
    '/webhooks/{id}': {
      get: {
        tags: ['Webhooks'],
        operationId: 'getWebhook',
        summary: 'Get a webhook',
        ...scoped('admin'),
        parameters: [idParam],
        responses: {
          200: ok(ref('Webhook')),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
      patch: {
        tags: ['Webhooks'],
        operationId: 'updateWebhook',
        summary: 'Change a webhook',
        description: 'Turning a webhook back on (enabled: true) resets its failure count. The kind cannot change.',
        ...scoped('admin'),
        parameters: [idParam],
        requestBody: jsonBody(ref('WebhookPatch'), { enabled: true }),
        responses: {
          200: ok(ref('Webhook')),
          400: errorRef('BadRequest'),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
      delete: {
        tags: ['Webhooks'],
        operationId: 'deleteWebhook',
        summary: 'Delete a webhook',
        ...scoped('admin'),
        parameters: [idParam],
        responses: {
          200: ok({ type: 'object', properties: { deleted: { const: true } } }),
          401: errorRef('Unauthorized'),
          403: errorRef('Forbidden'),
          404: errorRef('NotFound'),
        },
      },
    },
    '/webhooks/{id}/test': {
      post: {
        tags: ['Webhooks'],
        operationId: 'testWebhook',
        summary: 'Send a test message now',
        description: 'The result is shown and remembered (lastSuccessAt / lastError) but never turns the webhook off.',
        ...scoped('admin'),
        parameters: [idParam],
        responses: {
          200: ok({
            type: 'object',
            properties: {
              delivered: { type: 'boolean' },
              httpStatus: { type: 'integer', description: '0 when no response arrived.' },
              detail: { type: ['string', 'null'] },
              webhook: ref('Webhook'),
            },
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
      telegramSecret: {
        type: 'apiKey',
        in: 'header',
        name: 'X-Telegram-Bot-Api-Secret-Token',
        description: 'Derived from TELEGRAM_BOT_TOKEN and registered by POST /telegram/setup.',
      },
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
      PushStats: {
        type: 'object',
        properties: {
          webPush: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              subscriptions: { type: 'integer' },
              byChannel: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { channel: { type: 'string' }, subscribers: { type: 'integer' } },
                },
              },
            },
          },
          fcm: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              devices: { type: 'integer' },
              byPlatform: { type: 'object', additionalProperties: { type: 'integer' } },
            },
          },
          telegram: {
            type: 'object',
            properties: {
              enabled: { type: 'boolean' },
              botUsername: { type: ['string', 'null'] },
              chats: { type: 'integer' },
              subscriptions: { type: 'integer' },
            },
          },
          webhooks: { type: 'object', properties: { total: { type: 'integer' }, enabled: { type: 'integer' } } },
          pending: { type: 'object', properties: { jobs: { type: 'integer' }, retries: { type: 'integer' } } },
        },
      },
      DeliveryCounts: {
        type: 'object',
        properties: {
          sent: { type: 'integer', description: 'Accepted by the push service, Telegram or the webhook endpoint.' },
          failed: { type: 'integer', description: 'Rejected, or still failing after the last retry.' },
          removed: { type: 'integer', description: 'The device or subscription no longer existed and was removed.' },
          retrying: {
            type: 'integer',
            description: 'Waiting for another attempt, or for its turn under a rate limit.',
          },
          opened: { type: 'integer', description: 'Opens reported for this transport.' },
        },
      },
      DeliveryReport: {
        type: 'object',
        properties: {
          notificationId: { type: 'string' },
          channel: { type: 'string' },
          status: {
            type: 'string',
            enum: ['sending', 'done'],
            description: 'sending while messages are queued or waiting for a retry.',
          },
          totals: ref('DeliveryCounts'),
          transports: {
            type: 'object',
            properties: {
              webPush: ref('DeliveryCounts'),
              fcm: ref('DeliveryCounts'),
              telegram: ref('DeliveryCounts'),
              webhooks: ref('DeliveryCounts'),
              inbox: { ...ref('DeliveryCounts'), description: 'Only opened: opens reported from lists in your UI.' },
            },
          },
        },
      },
      Webhook: {
        type: 'object',
        properties: {
          id: { type: 'string', example: 'wh_Ab12Cd34Ef56' },
          name: { type: 'string' },
          kind: { type: 'string', enum: ['discord', 'slack', 'json'] },
          url: { type: 'string' },
          channels: {
            type: 'array',
            items: { type: 'string' },
            description: 'Channel names, prefixes ending in "*", or "*".',
          },
          types: { type: ['array', 'null'], items: ref('NotificationType'), description: 'Null: every type.' },
          secret: {
            type: ['string', 'null'],
            description:
              'json webhooks only. Each request has X-Webhook-Timestamp (Unix seconds) and X-Webhook-Signature: ' +
              '"v1=" + hex HMAC-SHA256(secret, timestamp + "." + raw body). Also X-Webhook-Id and X-Webhook-Event.',
          },
          enabled: { type: 'boolean' },
          failures: { type: 'integer', description: 'Rejected messages in a row; 20 turn the webhook off.' },
          lastSuccessAt: { type: ['integer', 'null'] },
          lastError: { type: ['string', 'null'] },
          lastErrorAt: { type: ['integer', 'null'] },
          createdAt: { type: 'integer' },
          updatedAt: { type: 'integer' },
        },
      },
      WebhookRequest: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'kind', 'url'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 100 },
          kind: {
            type: 'string',
            enum: ['discord', 'slack', 'json'],
            description:
              'discord: a Discord webhook URL; slack: a Slack incoming webhook URL; json: any public https URL.',
          },
          url: { type: 'string', maxLength: 2000 },
          channels: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 50,
            default: ['*'],
            description: 'Channel names, prefixes ending in "*", or "*". Private channels included.',
          },
          types: {
            type: ['array', 'null'],
            items: ref('NotificationType'),
            description: 'Omit or null for every type.',
          },
          enabled: { type: 'boolean', default: true },
        },
      },
      WebhookPatch: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 100 },
          url: { type: 'string', maxLength: 2000 },
          channels: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 50 },
          types: { type: ['array', 'null'], items: ref('NotificationType') },
          enabled: { type: 'boolean' },
          rotateSecret: { type: 'boolean', description: 'json webhooks: create a new signing secret.' },
        },
      },
      TelegramSubscription: {
        type: 'object',
        properties: {
          channel: { type: 'string' },
          chatId: { type: 'string' },
          source: {
            type: 'string',
            enum: ['admin', 'bot'],
            description: 'Linked by the owner, or by a chat through the bot.',
          },
          title: { type: ['string', 'null'] },
          createdAt: { type: 'integer' },
          lastError: { type: ['string', 'null'] },
        },
      },
      TelegramLink: {
        type: 'object',
        properties: {
          channel: { type: 'string' },
          chatId: { type: 'string' },
          title: { type: ['string', 'null'] },
          created: { type: 'boolean' },
        },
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
        required: ['channel'],
        description: 'Give title and body, or a template (fields given here override the template).',
        properties: { channel: ref('ChannelName'), ...contentProps, ...templateProps },
        anyOf: [{ required: ['title', 'body'] }, { required: ['template'] }],
      },
      BroadcastRequest: {
        type: 'object',
        additionalProperties: false,
        properties: {
          channels: { type: 'array', items: ref('ChannelName'), minItems: 1, maxItems: 50 },
          all: { const: true, description: 'Send to every existing channel. Use instead of channels.' },
          ...contentProps,
          ...templateProps,
        },
        oneOf: [{ required: ['channels'] }, { required: ['all'] }],
        anyOf: [{ required: ['title', 'body'] }, { required: ['template'] }],
      },
      Repeat: {
        type: 'object',
        additionalProperties: false,
        required: ['every'],
        properties: {
          every: { type: 'string', enum: ['hour', 'day', 'week', 'month'] },
          interval: { type: 'integer', minimum: 1, maximum: 1000, default: 1, description: 'Every N units.' },
          timezone: {
            type: 'string',
            default: 'UTC',
            description:
              'IANA zone, e.g. Europe/Stockholm. Days, weeks and months keep the local time across daylight saving changes.',
          },
          count: { type: 'integer', minimum: 1, description: 'Total number of sends, the first one included.' },
          until: { type: ['integer', 'string'], description: 'Last allowed send time: Unix ms or ISO 8601.' },
        },
      },
      ScheduleRequest: {
        type: 'object',
        additionalProperties: false,
        required: ['sendAt'],
        properties: {
          channel: ref('ChannelName'),
          channels: { type: 'array', items: ref('ChannelName'), minItems: 1, maxItems: 50 },
          all: { const: true, description: 'Every channel the caller may publish to, resolved at each send.' },
          ...contentProps,
          ...templateProps,
          sendAt: {
            type: ['integer', 'string'],
            description: 'Unix ms or ISO 8601 with an offset (2026-12-24T09:00:00+01:00). At most 366 days ahead.',
          },
          repeat: ref('Repeat'),
        },
        oneOf: [{ required: ['channel'] }, { required: ['channels'] }, { required: ['all'] }],
        anyOf: [{ required: ['title', 'body'] }, { required: ['template'] }],
      },
      Scheduled: {
        type: 'object',
        properties: {
          id: { type: 'string', example: 'sch_x1y2z3' },
          channels: { type: ['array', 'null'], items: { type: 'string' }, description: 'null: all channels.' },
          title: { type: 'string' },
          body: { type: 'string' },
          bodyText: { type: 'string' },
          type: ref('NotificationType'),
          url: { type: 'string' },
          data: { type: 'object', additionalProperties: true },
          ttl: { type: 'integer', description: 'Seconds each sent notification lives.' },
          sendAt: { type: 'integer', description: 'Next send (Unix ms).' },
          repeat: { oneOf: [ref('Repeat'), { type: 'null' }] },
          sentCount: { type: 'integer' },
          lastSentAt: { type: ['integer', 'null'] },
          createdAt: { type: 'integer' },
          createdBy: { type: 'string', description: '"admin" or the id of the key that created it.' },
        },
      },
      TemplateRequest: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'body'],
        properties: {
          description: { type: 'string', maxLength: 500 },
          title: { type: 'string', minLength: 1, maxLength: 255 },
          body: { type: 'string', minLength: 1, maxLength: 10000 },
          format: { type: 'string', enum: ['html', 'text'], default: 'html' },
          type: ref('NotificationType'),
          url: { type: 'string', maxLength: 2048, description: 'http(s) URL; placeholders allowed.' },
          data: { type: 'object', additionalProperties: true },
          ttl: { type: 'integer', minimum: 60 },
        },
      },
      Template: {
        type: 'object',
        properties: {
          name: ref('ChannelName'),
          description: { type: ['string', 'null'] },
          title: { type: 'string' },
          body: { type: 'string', description: 'Stored as written; sanitized after filling in.' },
          format: { type: 'string', enum: ['html', 'text'] },
          type: ref('NotificationType'),
          url: { type: ['string', 'null'] },
          data: { type: ['object', 'null'] },
          ttl: { type: ['integer', 'null'] },
          variables: {
            type: 'array',
            items: { type: 'object', properties: { name: { type: 'string' }, required: { type: 'boolean' } } },
            description: 'Placeholders used; required is false when every use has a {{name|fallback}}.',
          },
          createdAt: { type: 'integer' },
          updatedAt: { type: 'integer' },
        },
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
