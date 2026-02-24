/**
 * Cloudflare Worker Notification API — JavaScript Client SDK
 *
 * Read-only client for polling notifications from a channel.
 * No API key required — GET /notifications/:channel is public.
 *
 * Works in Node.js 18+ (native fetch) and modern browsers.
 *
 * @example
 * import { NotificationClient } from './NotificationClient.js';
 *
 * const client = new NotificationClient('https://your-worker.workers.dev');
 * const { data } = await client.getNotifications('my-app');
 */

// ─── Custom error ─────────────────────────────────────────────────────────────

export class NotificationAPIError extends Error {
  constructor(code, message, httpStatus = 0) {
    super(`[${code}] ${message}`);
    this.name       = 'NotificationAPIError';
    this.code       = code;
    this.httpStatus = httpStatus;
  }
}

// ─── Client ───────────────────────────────────────────────────────────────────

export class NotificationClient {
  /**
   * @param {string} baseUrl   Base URL of the Cloudflare Worker
   * @param {object} [opts]
   * @param {number} [opts.timeoutMs=10000]
   */
  constructor(baseUrl, { timeoutMs = 10_000 } = {}) {
    this._baseUrl   = baseUrl.replace(/\/$/, '');
    this._timeoutMs = timeoutMs;
  }

  // ─── Read operations ───────────────────────────────────────────────────────

  /**
   * List notifications for a channel.
   *
   * @param {string} channel
   * @param {object} [opts]
   * @param {'info'|'success'|'warning'|'error'} [opts.type]
   * @param {number}       [opts.limit=20]
   * @param {'asc'|'desc'} [opts.order='desc']
   * @param {string}       [opts.cursor]
   * @returns {Promise<{ data: Notification[], meta: PageMeta }>}
   */
  async getNotifications(channel, { type, limit = 20, order = 'desc', cursor } = {}) {
    const params = new URLSearchParams({ limit: String(limit), order });
    if (type)   params.set('type',   type);
    if (cursor) params.set('cursor', cursor);

    const result = await this._request(`/notifications/${channel}?${params}`);
    return { data: result.data ?? [], meta: result.meta ?? {} };
  }

  /**
   * Fetch a single notification by ID.
   * @returns {Promise<Notification>}
   */
  async getNotification(channel, id) {
    const result = await this._request(`/notifications/${channel}/${id}`);
    return result.data;
  }

  // ─── Multi-channel ─────────────────────────────────────────────────────────

  /**
   * Fetch notifications from multiple channels in parallel (Promise.all),
   * then merge and sort by createdAt descending.
   *
   * Channels that fail are skipped (their errors are in `errors`).
   * Only throws if every channel fails.
   *
   * @param {string[]} channels
   * @param {object}   [opts]
   * @param {'info'|'success'|'warning'|'error'} [opts.type]
   * @param {number}       [opts.limit=20]
   * @param {'asc'|'desc'} [opts.order='desc']
   * @returns {Promise<{ notifications: Notification[], errors: string[] }>}
   *
   * @example
   * const { notifications } = await client.getNotificationsFromChannels(
   *   ['store', 'payments', 'support'],
   *   { type: 'error', limit: 50 },
   * );
   */
  async getNotificationsFromChannels(channels, { type, limit = 20, order = 'desc' } = {}) {
    if (!channels.length) return { notifications: [], errors: [] };

    const results = await Promise.allSettled(
      channels.map(ch => this.getNotifications(ch, { type, limit, order })),
    );

    const all    = [];
    const errors = [];

    results.forEach((result, i) => {
      if (result.status === 'fulfilled') {
        all.push(...result.value.data);
      } else {
        errors.push(`[${channels[i]}] ${result.reason?.message ?? result.reason}`);
      }
    });

    if (!all.length && errors.length) {
      throw new NotificationAPIError('MULTI_CHANNEL_ERROR', errors.join('; '));
    }

    all.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));

    return { notifications: all, errors };
  }

  // ─── Pagination helper ─────────────────────────────────────────────────────

  /**
   * Async generator that yields all notifications, handling pagination automatically.
   *
   * @param {string} channel
   * @param {object} [opts]
   * @param {'info'|'success'|'warning'|'error'} [opts.type]
   * @param {'asc'|'desc'} [opts.order='desc']
   * @yields {Notification}
   *
   * @example
   * for await (const n of client.iterateNotifications('my-app')) {
   *   console.log(n.title);
   * }
   */
  async *iterateNotifications(channel, { type, order = 'desc' } = {}) {
    let cursor;
    do {
      const { data, meta } = await this.getNotifications(channel, { type, limit: 100, order, cursor });
      for (const n of data) yield n;
      cursor = meta.hasMore ? meta.cursor : undefined;
    } while (cursor);
  }

  // ─── HTTP transport ────────────────────────────────────────────────────────

  async _request(path) {
    const url        = this._baseUrl + path;
    const controller = new AbortController();
    const timer      = setTimeout(() => controller.abort(), this._timeoutMs);

    let response;
    try {
      response = await fetch(url, {
        headers: { 'Accept': 'application/json' },
        signal:  controller.signal,
      });
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new NotificationAPIError('TIMEOUT', `Request timed out after ${this._timeoutMs}ms`);
      }
      throw new NotificationAPIError('NETWORK_ERROR', err.message);
    } finally {
      clearTimeout(timer);
    }

    let json;
    try {
      json = await response.json();
    } catch {
      throw new NotificationAPIError('PARSE_ERROR', `Invalid JSON (HTTP ${response.status})`);
    }

    if (!json.success) {
      const err = json.error ?? {};
      throw new NotificationAPIError(
        err.code    ?? 'UNKNOWN',
        err.message ?? `HTTP ${response.status}`,
        response.status,
      );
    }

    return json;
  }
}

/**
 * @typedef {object} Notification
 * @property {string} id
 * @property {string} channel
 * @property {string} title
 * @property {string} body        HTML string
 * @property {'info'|'success'|'warning'|'error'} type
 * @property {number} createdAt   Unix ms
 * @property {number} expiresAt   Unix ms
 * @property {Record<string,unknown>} [data]
 */

/**
 * @typedef {object} PageMeta
 * @property {number}  count
 * @property {string}  [cursor]
 * @property {boolean} hasMore
 */
