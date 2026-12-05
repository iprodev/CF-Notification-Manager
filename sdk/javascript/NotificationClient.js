/**
 * Notification Manager API — JavaScript SDK (v2)
 *
 * Zero dependencies. Works in browsers, Node.js 18+, Deno, Bun and Cloudflare Workers.
 *
 * Public channels can be read without a key. Private channels need a key with the
 * "read" scope; writing needs "publish" or "manage" (or the master API key).
 *
 * @example Keep a list of notifications in sync (one request per poll for all channels)
 * import { NotificationClient } from './NotificationClient.js';
 * const client = new NotificationClient('https://your-worker.workers.dev');
 * const sync = client.sync(['my-shop', 'server-alerts']);
 * const stop = sync.watch((result) => render(result.notifications));
 *
 * @example Read private channels in an app: ship only a read-only key (scopes: ["read"])
 * const client = new NotificationClient(url, { apiKey: 'nmk_…' });
 *
 * @example Publish (server side only — never ship a publish or master key to browsers)
 * const admin = new NotificationClient(url, { apiKey: process.env.API_KEY });
 * await admin.notify({ channel: 'my-shop', title: 'New order', body: 'Order #1042', format: 'text' },
 *                    { idempotencyKey: 'order-1042' });
 */

export const SDK_VERSION = '2.4.0';

// ─── Errors ───────────────────────────────────────────────────────────────────

export class NotificationAPIError extends Error {
  /**
   * @param {string} code      API error code (e.g. INVALID_BODY) or TIMEOUT / NETWORK_ERROR / PARSE_ERROR
   * @param {string} message
   * @param {{ status?: number, details?: {path: string, message: string}[], retryAfter?: number }} [extra]
   */
  constructor(code, message, extra = {}) {
    super(`[${code}] ${message}`);
    this.name = 'NotificationAPIError';
    this.code = code;
    this.status = extra.status ?? 0;
    /** @deprecated use `status` */
    this.httpStatus = this.status;
    this.details = extra.details ?? [];
    /** Seconds to wait before retrying (from Retry-After), when the server sent one. */
    this.retryAfter = extra.retryAfter;
  }
}

// ─── Client ───────────────────────────────────────────────────────────────────

export class NotificationClient {
  /**
   * @param {string} baseUrl  Origin of the Worker, e.g. https://name.account.workers.dev
   * @param {object} [opts]
   * @param {string} [opts.apiKey]     The master API key or a scoped key (nmk_…). Sent with every request:
   *   reads need it only for private channels, writes always.
   * @param {number} [opts.timeoutMs=15000]
   * @param {typeof fetch} [opts.fetch] Custom fetch implementation.
   * @param {Record<string, string>} [opts.headers] Extra headers for every request.
   */
  constructor(baseUrl, { apiKey, timeoutMs = 15_000, fetch: fetchImpl, headers } = {}) {
    if (!baseUrl) throw new TypeError('baseUrl is required');
    this._baseUrl = String(baseUrl).replace(/\/+$/, '');
    this._apiKey = apiKey;
    this._timeoutMs = timeoutMs;
    this._fetch = fetchImpl ?? globalThis.fetch.bind(globalThis);
    this._headers = headers ?? {};
  }

  // ─── Reading (public channels need no key) ─────────────────────────────────

  /**
   * Incremental sync for up to 50 channels in one request.
   * Without `since` you get a snapshot; with `since` only changes.
   * @param {string[]} channels
   * @param {{ since?: string, limit?: number }} [opts]
   * @returns {Promise<FeedResult>}
   */
  async feed(channels, { since, limit } = {}) {
    if (!Array.isArray(channels) || channels.length === 0) throw new TypeError('channels must be a non-empty array');
    const params = new URLSearchParams({ channels: channels.join(',') });
    if (since) params.set('since', String(since));
    if (limit) params.set('limit', String(limit));
    const { data, meta } = await this._request('GET', `/feed?${params}`);
    return {
      items: data.items ?? [],
      deleted: data.deleted ?? [],
      cleared: data.cleared ?? [],
      cursor: meta.cursor,
      hasMore: Boolean(meta.hasMore),
      reset: Boolean(meta.reset),
      missing: meta.missing ?? [],
      pollAfter: Number(meta.pollAfter ?? 60),
    };
  }

  /**
   * Creates a {@link FeedSync} that keeps a local copy of the channels up to date.
   * @param {string[]} channels
   * @param {FeedSyncOptions} [opts]
   */
  sync(channels, opts) {
    return new FeedSync(this, channels, opts);
  }

  /**
   * One page of a channel.
   * @param {string} channel
   * @param {{ type?: NotificationType, limit?: number, order?: 'asc'|'desc', cursor?: string }} [opts]
   * @returns {Promise<{ data: Notification[], meta: { count: number, cursor?: string, hasMore: boolean } }>}
   */
  async getNotifications(channel, { type, limit = 20, order = 'desc', cursor } = {}) {
    const params = new URLSearchParams({ limit: String(limit), order });
    if (type) params.set('type', type);
    if (cursor) params.set('cursor', cursor);
    const result = await this._request('GET', `/notifications/${enc(channel)}?${params}`);
    return { data: result.data ?? [], meta: result.meta ?? { count: 0, hasMore: false } };
  }

  /** @returns {Promise<Notification>} */
  async getNotification(channel, id) {
    return (await this._request('GET', `/notifications/${enc(channel)}/${enc(id)}`)).data;
  }

  /**
   * Every notification of a channel, page by page.
   * @param {string} channel
   * @param {{ type?: NotificationType, order?: 'asc'|'desc' }} [opts]
   * @returns {AsyncGenerator<Notification>}
   */
  async *iterateNotifications(channel, { type, order = 'desc' } = {}) {
    let cursor;
    do {
      const { data, meta } = await this.getNotifications(channel, { type, limit: 100, order, cursor });
      for (const n of data) yield n;
      cursor = meta.hasMore ? meta.cursor : undefined;
    } while (cursor);
  }

  /**
   * Newest notifications of several channels, merged and sorted newest first.
   * Uses a single /feed request (v1 made one request per channel).
   * @param {string[]} channels
   * @param {{ type?: NotificationType, limit?: number }} [opts]  limit applies to the merged list (max 100)
   * @returns {Promise<{ notifications: Notification[], errors: string[], missing: string[] }>}
   */
  async getNotificationsFromChannels(channels, { type, limit = 50 } = {}) {
    if (!channels.length) return { notifications: [], errors: [], missing: [] };
    const result = await this.feed(channels, { limit: Math.min(limit, 100) });
    const notifications = result.items.filter((n) => !type || n.type === type).sort(newestFirst);
    return { notifications, errors: [], missing: result.missing };
  }

  /** @returns {Promise<{ status: string, version: string }>} */
  async health() {
    return (await this._request('GET', '/health')).data;
  }

  /**
   * Describes the key in use: its scopes and channel patterns (or `admin: true`).
   * @returns {Promise<SessionInfo>}
   */
  async session() {
    return (await this._request('GET', '/auth/session', undefined, { auth: true })).data;
  }

  // ─── Writing (key required) ────────────────────────────────────────────────

  /**
   * Sends a notification to one channel. Instead of title and body you can give
   * `template: 'name'` and `vars: { … }`.
   * @param {NotifyInput & TemplateFields} input
   * @param {{ idempotencyKey?: string }} [opts] Same key + same body within 24 h returns the original result.
   * @returns {Promise<Notification>}
   */
  async notify(input, { idempotencyKey } = {}) {
    return (await this._request('POST', '/notify', input, { auth: true, idempotencyKey })).data;
  }

  /**
   * Sends the same notification to several channels (`channels`) or to all (`all: true`).
   * @param {BroadcastInput} input
   * @param {{ idempotencyKey?: string }} [opts]
   * @returns {Promise<{ sent: number, channels: string[], notifications: {channel: string, id: string}[] }>}
   */
  async broadcast(input, { idempotencyKey } = {}) {
    return (await this._request('POST', '/broadcast', input, { auth: true, idempotencyKey })).data;
  }

  /** @returns {Promise<Notification>} */
  async updateNotification(channel, id, patch) {
    return (await this._request('PATCH', `/notifications/${enc(channel)}/${enc(id)}`, patch, { auth: true })).data;
  }

  /** @returns {Promise<void>} */
  async deleteNotification(channel, id) {
    await this._request('DELETE', `/notifications/${enc(channel)}/${enc(id)}`, undefined, { auth: true });
  }

  /** Deletes every notification in a channel. @returns {Promise<number>} number deleted */
  async clearChannel(channel) {
    return (await this._request('DELETE', `/notifications/${enc(channel)}`, undefined, { auth: true })).data.deleted;
  }

  /** @returns {Promise<Channel[]>} */
  async listChannels() {
    return (await this._request('GET', '/channels', undefined, { auth: true })).data;
  }

  /**
   * Creates a channel. Idempotent: an existing channel is returned unchanged.
   * @param {string} name
   * @param {{ visibility?: Visibility }} [opts]  Defaults to the server's DEFAULT_CHANNEL_VISIBILITY.
   * @returns {Promise<Channel>}
   */
  async createChannel(name, { visibility } = {}) {
    const body = visibility ? { name, visibility } : { name };
    return (await this._request('POST', '/channels', body, { auth: true })).data;
  }

  /**
   * Makes a channel public or private. Readers that lose access drop its notifications.
   * @param {string} name
   * @param {Visibility} visibility
   * @returns {Promise<Channel>}
   */
  async setChannelVisibility(name, visibility) {
    return (await this._request('PATCH', `/channels/${enc(name)}`, { visibility }, { auth: true })).data;
  }

  /** @returns {Promise<number>} notifications removed */
  async deleteChannel(name) {
    return (await this._request('DELETE', `/channels/${enc(name)}`, undefined, { auth: true })).data.notificationsRemoved;
  }

  /** @returns {Promise<{ channel: string, total: number, byType: Record<NotificationType, number> }>} */
  async getChannelStats(name) {
    return (await this._request('GET', `/channels/${enc(name)}/stats`, undefined, { auth: true })).data;
  }

  // ─── Scheduled notifications ───────────────────────────────────────────────

  /**
   * Sends a notification later, once or repeatedly. Give `channel`, `channels` or `all: true`,
   * the content (or a `template` with `vars`), `sendAt` (Date, Unix ms or ISO 8601) and optionally
   * `repeat: { every: 'hour'|'day'|'week'|'month', interval?, timezone?, count?, until? }`.
   * @param {ScheduleInput} input
   * @param {{ idempotencyKey?: string }} [opts]
   * @returns {Promise<Scheduled>}
   */
  async schedule(input, { idempotencyKey } = {}) {
    const body = { ...input, sendAt: toTime(input.sendAt) };
    if (input.repeat?.until !== undefined) body.repeat = { ...input.repeat, until: toTime(input.repeat.until) };
    return (await this._request('POST', '/scheduled', body, { auth: true, idempotencyKey })).data;
  }

  /** Pending scheduled notifications, next first. @returns {Promise<Scheduled[]>} */
  async listScheduled() {
    return (await this._request('GET', '/scheduled', undefined, { auth: true })).data;
  }

  /** @returns {Promise<Scheduled>} */
  async getScheduled(id) {
    return (await this._request('GET', `/scheduled/${enc(id)}`, undefined, { auth: true })).data;
  }

  /** Cancels a scheduled notification and its repeats. @returns {Promise<void>} */
  async cancelScheduled(id) {
    await this._request('DELETE', `/scheduled/${enc(id)}`, undefined, { auth: true });
  }

  // ─── Templates ─────────────────────────────────────────────────────────────

  /**
   * Creates or replaces a template. Use {{name}} or {{name|fallback}} in title, body and url;
   * send with `notify({ channel, template: 'name', vars: { … } })`.
   * @param {string} name
   * @param {TemplateInput} template
   * @returns {Promise<Template>}
   */
  async putTemplate(name, template) {
    return (await this._request('PUT', `/templates/${enc(name)}`, template, { auth: true })).data;
  }

  /** @returns {Promise<Template[]>} */
  async listTemplates() {
    return (await this._request('GET', '/templates', undefined, { auth: true })).data;
  }

  /** @returns {Promise<Template>} */
  async getTemplate(name) {
    return (await this._request('GET', `/templates/${enc(name)}`, undefined, { auth: true })).data;
  }

  /** @returns {Promise<void>} */
  async deleteTemplate(name) {
    await this._request('DELETE', `/templates/${enc(name)}`, undefined, { auth: true });
  }

  // ─── Delivery reports ──────────────────────────────────────────────────────

  /**
   * Messages sent, failed, removed and retrying per transport, and the opens reported.
   * Needs a key with publish access to the channel.
   * @returns {Promise<DeliveryReport>}
   */
  async getDelivery(channel, id) {
    return (await this._request('GET', `/notifications/${enc(channel)}/${enc(id)}/delivery`, undefined, { auth: true }))
      .data;
  }

  /**
   * Counts an open in the delivery report. Call it when a user opens a notification in your
   * app ('fcm' for a tapped FCM notification) or in a list in your UI ('inbox'). The service
   * worker reports Web Push clicks itself. Private channels need an apiKey with read access.
   * @param {string} channel
   * @param {string} id
   * @param {{ source?: 'inbox'|'fcm'|'webpush' }} [opts]
   * @returns {Promise<void>}
   */
  async reportOpened(channel, id, { source = 'inbox' } = {}) {
    await this._request('POST', `/notifications/${enc(channel)}/${enc(id)}/opened`, { source });
  }

  // ─── Webhooks (master key or panel session) ────────────────────────────────

  /** @returns {Promise<Webhook[]>} */
  async listWebhooks() {
    return (await this._request('GET', '/webhooks', undefined, { auth: true })).data;
  }

  /**
   * Posts new notifications to Discord, Slack or your own server ('json', signed: keep `secret`).
   * @param {WebhookInput} input
   * @returns {Promise<Webhook>}
   */
  async createWebhook(input) {
    return (await this._request('POST', '/webhooks', input, { auth: true })).data;
  }

  /** @returns {Promise<Webhook>} */
  async getWebhook(id) {
    return (await this._request('GET', `/webhooks/${enc(id)}`, undefined, { auth: true })).data;
  }

  /**
   * Changes name, url, channels, types or enabled; `rotateSecret: true` makes a new signing secret.
   * @returns {Promise<Webhook>}
   */
  async updateWebhook(id, patch) {
    return (await this._request('PATCH', `/webhooks/${enc(id)}`, patch, { auth: true })).data;
  }

  /** @returns {Promise<void>} */
  async deleteWebhook(id) {
    await this._request('DELETE', `/webhooks/${enc(id)}`, undefined, { auth: true });
  }

  /**
   * Sends a test message now.
   * @returns {Promise<{ delivered: boolean, httpStatus: number, detail: string|null, webhook: Webhook }>}
   */
  async testWebhook(id) {
    return (await this._request('POST', `/webhooks/${enc(id)}/test`, undefined, { auth: true })).data;
  }

  // ─── Native apps (FCM) ─────────────────────────────────────────────────────

  /**
   * Registers a native app's FCM registration token for channels (replacing an earlier list).
   * Call it at every app start and whenever the token changes. Private channels need an apiKey
   * with read access. Needs FCM_SERVICE_ACCOUNT on the server.
   * @param {string} token
   * @param {string[]} channels
   * @param {{ platform?: 'android'|'ios'|'web' }} [opts]
   * @returns {Promise<{ id: string, channels: string[], missing: string[] }>}
   */
  async registerDevice(token, channels, { platform = 'android' } = {}) {
    const { data, meta } = await this._request('POST', '/push/devices', { token, platform, channels });
    return { id: data.id, channels: data.channels, missing: meta?.missing ?? [] };
  }

  /** @returns {Promise<boolean>} false when the token was not registered */
  async unregisterDevice(token) {
    return (await this._request('POST', '/push/devices/unregister', { token })).data.unregistered;
  }

  // ─── Push notifications (browsers) ─────────────────────────────────────────

  /**
   * Turns on push notifications for `channels` in this browser (replacing any earlier list).
   * Notifications then arrive even when the page is closed. Asks for permission, registers
   * the service worker (`push-sw.js` from this SDK, served from your site) and sends the
   * subscription to the API. Private channels need an apiKey with read access.
   * iPhone and iPad support this only for web apps added to the Home Screen.
   *
   * @param {string[]} channels
   * @param {{ serviceWorker?: string, registration?: ServiceWorkerRegistration }} [opts]
   *   serviceWorker: URL of push-sw.js on your site (default '/push-sw.js').
   * @returns {Promise<{ id: string, channels: string[], missing: string[], endpoint: string }>}
   */
  async subscribePush(channels, { serviceWorker = '/push-sw.js', registration } = {}) {
    if (!NotificationClient.pushSupported()) {
      throw new NotificationAPIError('UNSUPPORTED', 'This browser does not support push notifications here');
    }
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      throw new NotificationAPIError('PERMISSION_DENIED', 'Notifications are blocked for this site');
    }
    const { publicKey } = (await this.pushConfig()).webPush;
    const reg = registration ?? (await this._registerWorker(serviceWorker));
    let sub = await reg.pushManager.getSubscription();
    if (sub && !sameKey(sub.options?.applicationServerKey, publicKey)) {
      await sub.unsubscribe(); // made for another server
      sub = null;
    }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64Url(publicKey) });
    const { data, meta } = await this._request('POST', '/push/subscriptions', { subscription: sub.toJSON(), channels });
    await savePushState({ channels: data.channels, publicKey, token: this._apiKey ?? null });
    return { id: data.id, channels: data.channels, missing: meta?.missing ?? [], endpoint: sub.endpoint };
  }

  /**
   * Turns push notifications off in this browser.
   * @param {{ serviceWorker?: string, registration?: ServiceWorkerRegistration }} [opts]
   * @returns {Promise<boolean>} false when this browser was not subscribed
   */
  async unsubscribePush({ serviceWorker = '/push-sw.js', registration } = {}) {
    if (!NotificationClient.pushSupported()) return false;
    const reg = registration ?? (await navigator.serviceWorker.getRegistration(new URL(serviceWorker, location.href).href));
    const sub = await reg?.pushManager.getSubscription();
    if (!sub) return false;
    await this._request('POST', '/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe();
    await savePushState(null);
    return true;
  }

  /**
   * Whether this browser can receive push notifications and is subscribed.
   * @param {{ serviceWorker?: string }} [opts]
   * @returns {Promise<{ supported: boolean, permission: string, subscribed: boolean, channels: string[] }>}
   */
  async pushStatus({ serviceWorker = '/push-sw.js' } = {}) {
    if (!NotificationClient.pushSupported()) {
      return { supported: false, permission: 'unsupported', subscribed: false, channels: [] };
    }
    const reg = await navigator.serviceWorker.getRegistration(new URL(serviceWorker, location.href).href);
    const sub = await reg?.pushManager.getSubscription();
    const state = sub ? await loadPushState() : null;
    return { supported: true, permission: Notification.permission, subscribed: Boolean(sub), channels: state?.channels ?? [] };
  }

  /** VAPID public key and Telegram bot of this deployment. */
  async pushConfig() {
    return (await this._request('GET', '/push/config')).data;
  }

  /** True where the Push API is available (on iOS: only in web apps added to the Home Screen). */
  static pushSupported() {
    return (
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      typeof window !== 'undefined' &&
      'PushManager' in window &&
      typeof Notification !== 'undefined'
    );
  }

  async _registerWorker(url) {
    const script = new URL(url, location.href);
    script.searchParams.set('api', this._baseUrl);
    const reg = await navigator.serviceWorker.register(script.href);
    const worker = reg.installing ?? reg.waiting ?? reg.active;
    if (worker && worker.state !== 'activated') {
      await new Promise((resolve) => {
        worker.addEventListener('statechange', () => worker.state === 'activated' && resolve());
        setTimeout(resolve, 10_000);
      });
    }
    return reg;
  }

  // ─── API keys (master API key only) ────────────────────────────────────────

  /**
   * Creates a scoped key. The token is returned only here; store it safely.
   * @param {{ name: string, scopes: Scope[], channels: string[], expiresInDays?: number }} input
   *   channels: exact names, prefixes ending in "*" (e.g. "user-*"), or "*" for all.
   * @returns {Promise<{ key: ApiKey, token: string }>}
   */
  async createKey(input) {
    return (await this._request('POST', '/keys', input, { auth: true })).data;
  }

  /** @returns {Promise<ApiKey[]>} */
  async listKeys() {
    return (await this._request('GET', '/keys', undefined, { auth: true })).data;
  }

  /** Revokes a key at once. @returns {Promise<ApiKey>} */
  async revokeKey(id) {
    return (await this._request('DELETE', `/keys/${enc(id)}`, undefined, { auth: true })).data;
  }

  // ─── Transport ─────────────────────────────────────────────────────────────

  async _request(method, path, body, { auth = false, idempotencyKey } = {}) {
    const headers = { Accept: 'application/json', ...this._headers };
    if (auth && !this._apiKey) {
      throw new NotificationAPIError('UNAUTHORIZED', 'This method needs an apiKey in the client options');
    }
    if (this._apiKey) headers.Authorization = `Bearer ${this._apiKey}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this._timeoutMs) : null;
    try {
      let response;
      try {
        response = await this._fetch(this._baseUrl + path, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller?.signal,
        });
      } catch (err) {
        if (err?.name === 'AbortError') {
          throw new NotificationAPIError('TIMEOUT', `Request timed out after ${this._timeoutMs} ms`);
        }
        throw new NotificationAPIError('NETWORK_ERROR', err?.message ?? String(err));
      }

      let json;
      try {
        json = await response.json();
      } catch (err) {
        if (err?.name === 'AbortError') {
          throw new NotificationAPIError('TIMEOUT', `Request timed out after ${this._timeoutMs} ms`);
        }
        throw new NotificationAPIError('PARSE_ERROR', `Invalid JSON (HTTP ${response.status})`, {
          status: response.status,
          retryAfter: retryAfter(response),
        });
      }

      if (!json?.success) {
        const e = json?.error ?? {};
        throw new NotificationAPIError(e.code ?? 'UNKNOWN', e.message ?? `HTTP ${response.status}`, {
          status: response.status,
          details: e.details,
          retryAfter: retryAfter(response),
        });
      }
      return json;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

// ─── Webhook signatures ───────────────────────────────────────────────────────

/**
 * Checks a request from a "json" webhook on your server. Pass the raw body (as received,
 * before parsing) and the X-Webhook-Timestamp and X-Webhook-Signature headers.
 * Requests older than `toleranceSeconds` are rejected (0 turns the age check off).
 *
 * @example
 * const ok = await verifyWebhook(process.env.WEBHOOK_SECRET, rawBody,
 *   req.headers['x-webhook-timestamp'], req.headers['x-webhook-signature']);
 * @param {string} secret
 * @param {string} body
 * @param {string|number|null|undefined} timestamp
 * @param {string|null|undefined} signature
 * @param {{ toleranceSeconds?: number }} [opts]
 * @returns {Promise<boolean>}
 */
export async function verifyWebhook(secret, body, timestamp, signature, { toleranceSeconds = 300 } = {}) {
  const ts = Number(timestamp);
  if (!secret || !signature || !Number.isInteger(ts)) return false;
  if (toleranceSeconds > 0 && Math.abs(Date.now() / 1000 - ts) > toleranceSeconds) return false;
  const subtle = globalThis.crypto?.subtle ?? (await import('node:crypto')).webcrypto.subtle;
  const encoder = new TextEncoder();
  const key = await subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await subtle.sign('HMAC', key, encoder.encode(`${ts}.${body}`)));
  const expected = 'v1=' + [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
  const given = String(signature).trim();
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

// ─── FeedSync ─────────────────────────────────────────────────────────────────

/**
 * Keeps a local, always-consistent copy of one or more channels using /feed.
 * Persist `exportState()` (e.g. in localStorage) and pass it back as `state` to
 * resume without downloading everything again.
 */
export class FeedSync {
  /**
   * @param {NotificationClient} client
   * @param {string[]} channels  1–50 channel names
   * @param {FeedSyncOptions} [opts]
   */
  constructor(client, channels, { state, limit = 50 } = {}) {
    if (!Array.isArray(channels) || channels.length === 0) throw new TypeError('channels must be a non-empty array');
    this.client = client;
    this.channels = [...new Set(channels)].sort();
    this.limit = limit;
    /** @type {Map<string, Notification>} */
    this._items = new Map();
    this._cursor = undefined;
    this._pollAfter = 60;
    this._missing = [];
    if (state && sameChannels(state.channels, this.channels)) {
      this._cursor = state.cursor ?? undefined;
      for (const n of state.items ?? []) this._items.set(n.id, n);
    }
  }

  /** Current cursor (pass to `feed({ since })`). */
  get cursor() {
    return this._cursor;
  }

  /** Active notifications, newest first. */
  get notifications() {
    const now = Date.now();
    return [...this._items.values()].filter((n) => n.expiresAt > now).sort(newestFirst);
  }

  /** Requested channels that do not exist, or that the key cannot read, at the last sync. */
  get missing() {
    return this._missing;
  }

  /** Seconds the server asked us to wait before the next sync. */
  get pollAfter() {
    return this._pollAfter;
  }

  /** Serializable state for persistence. */
  exportState() {
    return { version: 1, channels: this.channels, cursor: this._cursor, items: [...this._items.values()] };
  }

  toJSON() {
    return this.exportState();
  }

  /**
   * Fetches all pending changes (following `hasMore`) and applies them.
   * @returns {Promise<SyncResult>}
   */
  async sync() {
    const before = new Map(this._items);
    let page;
    let rounds = 0;
    do {
      page = await this.client.feed(this.channels, { since: this._cursor, limit: this.limit });
      this._apply(page);
      rounds++;
    } while (page.hasMore && rounds < 50);

    this._pollAfter = page.pollAfter;
    this._missing = page.missing;
    return this._diff(before);
  }

  /** Drops expired items and describes what changed since `before`. */
  _diff(before) {
    const now = Date.now();
    for (const [id, n] of this._items) if (n.expiresAt <= now) this._items.delete(id);
    const added = [];
    const updated = [];
    for (const [id, n] of this._items) {
      const old = before.get(id);
      if (!old) added.push(n);
      else if (old.updatedAt !== n.updatedAt) updated.push(n);
    }
    const removed = [...before.keys()].filter((id) => !this._items.has(id));
    return {
      notifications: this.notifications,
      added,
      updated,
      removed,
      changed: added.length + updated.length + removed.length > 0,
      pollAfter: this._pollAfter,
      missing: this._missing,
    };
  }

  _apply(page) {
    if (page.reset || this._cursor === undefined) this._items.clear();
    // A cleared channel (any reason, including access_revoked) and a channel we can no longer
    // read (listed in missing) both lose their local notifications.
    const gone = new Set([...page.cleared.map((c) => c.channel), ...(page.missing ?? [])]);
    if (gone.size > 0) {
      for (const [id, n] of this._items) if (gone.has(n.channel)) this._items.delete(id);
    }
    for (const d of page.deleted) this._items.delete(d.id);
    for (const n of page.items) this._items.set(n.id, n);
    this._cursor = page.cursor;
  }

  /**
   * Syncs now and then keeps syncing, waiting `pollAfter` seconds between calls,
   * honouring Retry-After and backing off on errors. In browsers it pauses while
   * the page is hidden. Returns a function that stops the loop.
   *
   * @param {(result: SyncResult) => void} onChange  Called after the first sync and whenever something changed.
   * @param {{ onError?: (err: Error) => void, pauseWhenHidden?: boolean, minIntervalSeconds?: number }} [opts]
   * @returns {() => void}
   */
  watch(onChange, { onError, pauseWhenHidden = true, minIntervalSeconds = 0 } = {}) {
    let stopped = false;
    let timer = null;
    let failures = 0;
    let first = true;
    const doc = typeof document !== 'undefined' ? document : null;
    const hidden = () => Boolean(pauseWhenHidden && doc && doc.visibilityState === 'hidden');

    const schedule = (seconds) => {
      if (stopped) return;
      timer = setTimeout(tick, Math.max(seconds, minIntervalSeconds) * 1000);
    };

    const tick = async () => {
      timer = null;
      if (stopped) return;
      if (hidden()) return; // resumed by the visibilitychange listener
      try {
        const result = await this.sync();
        failures = 0;
        if (first || result.changed) onChange(result);
        first = false;
        schedule(result.pollAfter);
      } catch (err) {
        failures++;
        onError?.(err);
        const wait = err?.retryAfter ?? Math.min(60 * 2 ** (failures - 1), 900);
        schedule(wait);
      }
    };

    const onVisible = () => {
      if (!stopped && doc.visibilityState === 'visible' && timer === null) tick();
    };
    if (doc && pauseWhenHidden) doc.addEventListener('visibilitychange', onVisible);

    tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (doc && pauseWhenHidden) doc.removeEventListener('visibilitychange', onVisible);
    };
  }
}

// ─── Real-time ────────────────────────────────────────────────────────────────

/**
 * Real-time version of `watch()`: one WebSocket to /ws receives every change as it
 * happens (one request per connection instead of one per poll). Reconnects with
 * exponential backoff and resumes from the last cursor, sends a "ping" heartbeat,
 * closes while the page is hidden, and falls back to `watch()` where WebSocket is
 * not available. Stops with an UNAUTHORIZED error when the key is revoked or
 * expires. Returns a function that stops it.
 *
 * @param {(result: SyncResult) => void} onChange
 * @param {{ onError?: (err: Error) => void, onStatus?: (status: 'connecting'|'live'|'offline') => void,
 *   pauseWhenHidden?: boolean, heartbeatSeconds?: number, WebSocket?: typeof WebSocket }} [opts]
 * @returns {() => void}
 */
FeedSync.prototype.live = function live(onChange, opts = {}) {
  const { onError, onStatus, pauseWhenHidden = true, heartbeatSeconds = 240 } = opts;
  const WS = opts.WebSocket ?? globalThis.WebSocket;
  if (typeof WS !== 'function') return this.watch(onChange, { onError, pauseWhenHidden });

  const doc = typeof document !== 'undefined' ? document : null;
  const hidden = () => Boolean(pauseWhenHidden && doc && doc.visibilityState === 'hidden');
  let stopped = false;
  let socket = null;
  let retry = 0;
  let reconnectTimer = null;
  let heartbeat = null;
  let pongTimer = null;
  let first = true;
  let before = new Map(this._items);

  const status = (s) => onStatus?.(s);
  const clearTimers = () => {
    clearInterval(heartbeat);
    clearTimeout(pongTimer);
    heartbeat = pongTimer = null;
  };

  const emit = () => {
    const result = this._diff(before);
    before = new Map(this._items);
    if (first || result.changed) onChange(result);
    first = false;
  };

  const connect = () => {
    reconnectTimer = null;
    if (stopped || socket || hidden()) return;
    const url = new URL(this.client._baseUrl + '/ws');
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('channels', this.channels.join(','));
    if (this._cursor) url.searchParams.set('since', this._cursor);
    // Browsers cannot set headers on WebSockets, so the key goes in the query string.
    if (this.client._apiKey) url.searchParams.set('token', this.client._apiKey);

    status('connecting');
    let opened = false;
    const ws = new WS(url.toString());
    socket = ws;

    ws.onopen = () => {
      opened = true;
      retry = 0;
      status('live');
      heartbeat = setInterval(() => {
        if (ws.readyState !== 1) return;
        ws.send('ping');
        pongTimer = setTimeout(() => ws.close(), 15_000);
      }, heartbeatSeconds * 1000);
    };

    ws.onmessage = (event) => {
      const text = typeof event.data === 'string' ? event.data : String(event.data);
      if (text === 'pong') return clearTimeout(pongTimer);
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (msg.type !== 'sync' && msg.type !== 'changes') return;
      this._apply({
        items: msg.data?.items ?? [],
        deleted: msg.data?.deleted ?? [],
        cleared: msg.data?.cleared ?? [],
        missing: msg.type === 'sync' ? (msg.meta?.missing ?? []) : [],
        cursor: msg.meta?.cursor,
        reset: Boolean(msg.meta?.reset),
      });
      if (msg.type === 'sync') {
        this._missing = msg.meta?.missing ?? [];
        if (msg.meta?.hasMore) return; // more catch-up pages follow
      }
      emit();
    };

    ws.onerror = () => {};
    ws.onclose = (event) => {
      if (socket !== ws) return;
      socket = null;
      clearTimers();
      status('offline');
      if (event?.code === 4001) {
        // The key expired or was revoked: reconnecting with it would fail again.
        stopped = true;
        onError?.(new NotificationAPIError('UNAUTHORIZED', event.reason || 'Credentials expired or revoked', { status: 401 }));
        return;
      }
      if (stopped || hidden()) return;
      if (!opened) {
        retry++;
        if (retry === 1) {
          // One HTTP sync tells a revoked key (401) apart from a network problem,
          // and keeps the data fresh while the socket is down.
          this.sync().then(
            () => emit(),
            (err) => {
              if (err?.status === 401) {
                stopped = true;
                clearTimeout(reconnectTimer);
              }
              onError?.(err);
            },
          );
        }
        onError?.(new NotificationAPIError('NETWORK_ERROR', 'WebSocket connection failed'));
      }
      const delay = Math.min(1000 * 2 ** retry, 60_000) + Math.random() * 1000;
      reconnectTimer = setTimeout(connect, delay);
    };
  };

  const onVisibility = () => {
    if (stopped) return;
    if (doc.visibilityState === 'hidden') {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      const ws = socket;
      socket = null;
      clearTimers();
      ws?.close(1000);
      status('offline');
    } else if (!socket && !reconnectTimer) {
      connect();
    }
  };
  if (doc && pauseWhenHidden) doc.addEventListener('visibilitychange', onVisibility);

  connect();
  return () => {
    stopped = true;
    clearTimeout(reconnectTimer);
    clearTimers();
    const ws = socket;
    socket = null;
    ws?.close(1000);
    if (doc && pauseWhenHidden) doc.removeEventListener('visibilitychange', onVisibility);
  };
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function enc(value) {
  return encodeURIComponent(String(value));
}

function newestFirst(a, b) {
  return (b.createdAt ?? 0) - (a.createdAt ?? 0);
}

function sameChannels(a, b) {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  const sorted = [...a].sort();
  return sorted.every((c, i) => c === b[i]);
}

function toTime(value) {
  if (value instanceof Date) return value.getTime();
  return value;
}

function fromBase64Url(value) {
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function sameKey(buffer, publicKey) {
  if (!buffer) return true;
  const a = new Uint8Array(buffer);
  const b = fromBase64Url(publicKey);
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// The service worker reads this to subscribe again when the browser replaces a subscription.
const PUSH_CACHE = 'nm-push';
const PUSH_STATE_URL = '/__nm-push-state';

async function savePushState(state) {
  if (typeof caches === 'undefined') return;
  const cache = await caches.open(PUSH_CACHE);
  if (state) await cache.put(PUSH_STATE_URL, new Response(JSON.stringify(state)));
  else await cache.delete(PUSH_STATE_URL);
}

async function loadPushState() {
  if (typeof caches === 'undefined') return null;
  const res = await (await caches.open(PUSH_CACHE)).match(PUSH_STATE_URL);
  return res ? res.json() : null;
}

function retryAfter(response) {
  const value = response.headers?.get?.('retry-after');
  const n = value ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/**
 * @typedef {'info'|'success'|'warning'|'error'} NotificationType
 * @typedef {{ id: string, channel: string, title: string, body: string, bodyText: string, type: NotificationType,
 *   url?: string, data?: Record<string, unknown>, createdAt: number, updatedAt: number, expiresAt: number }} Notification
 * @typedef {'public'|'private'} Visibility
 * @typedef {'read'|'publish'|'manage'} Scope
 * @typedef {{ name: string, visibility: Visibility, createdAt: number, totalSent: number, lastActivityAt: number|null,
 *   stats: { total: number, byType: Record<NotificationType, number> } }} Channel
 * @typedef {{ id: string, name: string, hint: string, scopes: Scope[], channels: string[], createdAt: number,
 *   expiresAt: number|null, lastUsedAt: number|null, revokedAt: number|null }} ApiKey
 * @typedef {{ via: 'api_key'|'session'|'key', admin: boolean, keyId?: string, name?: string, scopes?: Scope[],
 *   channels?: string[], expiresAt: number|null }} SessionInfo
 * @typedef {{ items: Notification[], deleted: {channel: string, id: string, reason: string}[],
 *   cleared: {channel: string, reason: string}[], cursor: string, hasMore: boolean, reset: boolean,
 *   missing: string[], pollAfter: number }} FeedResult
 * @typedef {{ notifications: Notification[], added: Notification[], updated: Notification[], removed: string[],
 *   changed: boolean, pollAfter: number, missing: string[] }} SyncResult
 * @typedef {{ state?: { channels: string[], cursor?: string, items: Notification[] }, limit?: number }} FeedSyncOptions
 * @typedef {{ title: string, body: string, format?: 'html'|'text', type?: NotificationType, url?: string,
 *   data?: Record<string, unknown>, ttl?: number }} ContentInput
 * @typedef {{ template?: string, vars?: Record<string, string|number|boolean> }} TemplateFields
 * @typedef {ContentInput & { channel: string }} NotifyInput
 * @typedef {{ every: 'hour'|'day'|'week'|'month', interval?: number, timezone?: string, count?: number,
 *   until?: Date|number|string }} Repeat
 * @typedef {Partial<ContentInput> & TemplateFields & { channel?: string, channels?: string[], all?: true,
 *   sendAt: Date|number|string, repeat?: Repeat }} ScheduleInput
 * @typedef {{ id: string, channels: string[]|null, title: string, body: string, bodyText: string, type: NotificationType,
 *   url?: string, data?: Record<string, unknown>, ttl: number, sendAt: number, repeat: Repeat|null, sentCount: number,
 *   lastSentAt: number|null, createdAt: number, createdBy: string }} Scheduled
 * @typedef {{ description?: string, title: string, body: string, format?: 'html'|'text', type?: NotificationType,
 *   url?: string, data?: Record<string, unknown>, ttl?: number }} TemplateInput
 * @typedef {TemplateInput & { name: string, variables: { name: string, required: boolean }[], createdAt: number,
 *   updatedAt: number }} Template
 * @typedef {ContentInput & ({ channels: string[] } | { all: true })} BroadcastInput
 */
