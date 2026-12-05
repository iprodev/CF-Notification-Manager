/**
 * Delivery reports: how many messages of a notification were sent, failed or
 * dropped per transport, and how often it was opened.
 *
 * Counters are added up in memory during a delivery batch and written once per
 * notification and transport, so a fan-out to thousands of subscribers costs a
 * handful of storage writes.
 */

export const TRANSPORTS = ['webpush', 'fcm', 'telegram', 'webhook', 'inbox'] as const;
export type Transport = (typeof TRANSPORTS)[number];
/** Where an "opened" report comes from. */
export const OPEN_SOURCES = ['webpush', 'fcm', 'inbox'] as const;
export type OpenSource = (typeof OPEN_SOURCES)[number];

export const DELIVERY_SCHEMA = `
CREATE TABLE IF NOT EXISTS deliveries (
  notification_id TEXT NOT NULL,
  transport TEXT NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  removed INTEGER NOT NULL DEFAULT 0,
  opened INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (notification_id, transport)
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS deliveries_cleanup AFTER DELETE ON notifications BEGIN
  DELETE FROM deliveries WHERE notification_id = OLD.id;
END;
`;

export interface DeliveryCounts {
  /** Accepted by the push service, Telegram or the webhook endpoint. */
  sent: number;
  /** Rejected, or still failing after the last retry. */
  failed: number;
  /** The device or subscription no longer existed and was removed. */
  removed: number;
  /** Waiting for another attempt, or for its turn under a rate limit. */
  retrying: number;
  /** Times the notification was opened (reported by apps, the service worker or inboxes). */
  opened: number;
}

export interface DeliveryReport {
  notificationId: string;
  channel: string;
  /** "sending" while messages are still queued or waiting for a retry. */
  status: 'sending' | 'done';
  totals: DeliveryCounts;
  transports: {
    webPush: DeliveryCounts;
    fcm: DeliveryCounts;
    telegram: DeliveryCounts;
    webhooks: DeliveryCounts;
    inbox: DeliveryCounts;
  };
}

const KEYS: Record<Transport, keyof DeliveryReport['transports']> = {
  webpush: 'webPush',
  fcm: 'fcm',
  telegram: 'telegram',
  webhook: 'webhooks',
  inbox: 'inbox',
};

export type TallyField = 'sent' | 'failed' | 'removed';

/** Counters of one delivery batch, written with flush(). */
export class Tally {
  private readonly counts = new Map<string, Record<TallyField, number>>();

  add(notificationId: string, transport: Transport, field: TallyField): void {
    const key = `${notificationId}\u0000${transport}`;
    let c = this.counts.get(key);
    if (!c) this.counts.set(key, (c = { sent: 0, failed: 0, removed: 0 }));
    c[field]++;
  }

  flush(sql: SqlStorage): void {
    for (const [key, c] of this.counts) {
      const [id, transport] = key.split('\u0000') as [string, Transport];
      // Skip notifications removed while the batch ran (the cleanup trigger has already fired).
      sql.exec(
        `INSERT INTO deliveries (notification_id, transport, sent, failed, removed)
         SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM notifications WHERE id = ?)
         ON CONFLICT (notification_id, transport) DO UPDATE SET sent = sent + excluded.sent,
           failed = failed + excluded.failed, removed = removed + excluded.removed`,
        id,
        transport,
        c.sent,
        c.failed,
        c.removed,
        id,
      );
    }
    this.counts.clear();
  }
}

export function recordOpen(sql: SqlStorage, notificationId: string, source: OpenSource): void {
  sql.exec(
    `INSERT INTO deliveries (notification_id, transport, opened) VALUES (?, ?, 1)
     ON CONFLICT (notification_id, transport) DO UPDATE SET opened = opened + 1`,
    notificationId,
    source,
  );
}

function zero(): DeliveryCounts {
  return { sent: 0, failed: 0, removed: 0, retrying: 0, opened: 0 };
}

export function deliveryReport(sql: SqlStorage, notificationId: string, channel: string): DeliveryReport {
  const transports: DeliveryReport['transports'] = {
    webPush: zero(),
    fcm: zero(),
    telegram: zero(),
    webhooks: zero(),
    inbox: zero(),
  };
  const rows = sql
    .exec<{ transport: string; sent: number; failed: number; removed: number; opened: number }>(
      'SELECT transport, sent, failed, removed, opened FROM deliveries WHERE notification_id = ?',
      notificationId,
    )
    .toArray();
  for (const r of rows) {
    const t = transports[KEYS[r.transport as Transport] ?? 'inbox'];
    t.sent += r.sent;
    t.failed += r.failed;
    t.removed += r.removed;
    t.opened += r.opened;
  }
  // Retries of "webpush" jobs cover browsers and FCM devices; the subscription tells them apart.
  const retries = sql
    .exec<{ kind: string; sub_kind: string | null; n: number }>(
      `SELECT r.kind AS kind, s.kind AS sub_kind, COUNT(*) AS n FROM push_retries r
         LEFT JOIN push_subscriptions s ON r.kind = 'webpush' AND s.id = r.target
       WHERE r.notification_id = ? GROUP BY 1, 2`,
      notificationId,
    )
    .toArray();
  for (const r of retries) {
    const transport: Transport =
      r.kind === 'telegram' ? 'telegram' : r.kind === 'webhook' ? 'webhook' : r.sub_kind === 'fcm' ? 'fcm' : 'webpush';
    transports[KEYS[transport]].retrying += r.n;
  }
  const queued =
    sql.exec('SELECT 1 AS x FROM push_jobs WHERE notification_id = ? LIMIT 1', notificationId).toArray().length > 0;

  const totals = zero();
  for (const t of Object.values(transports)) {
    for (const k of Object.keys(totals) as (keyof DeliveryCounts)[]) totals[k] += t[k];
  }
  return {
    notificationId,
    channel,
    status: queued || totals.retrying > 0 ? 'sending' : 'done',
    totals,
    transports,
  };
}
