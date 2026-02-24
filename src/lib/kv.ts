import type { Channel, ListOptions, Notification } from '../types';

// ─── Key helpers ──────────────────────────────────────────────────────────────

function notifKey(channel: string, createdAt: number, id: string): string {
  return `notif:${channel}:${String(createdAt).padStart(15, '0')}:${id}`;
}

function channelKey(name: string): string {
  return `channel:${name}`;
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

async function getAllNotifKeysWithMeta(
  kv: KVNamespace,
  channel: string,
): Promise<{ name: string; expiration?: number }[]> {
  const prefix = `notif:${channel}:`;
  const keys: { name: string; expiration?: number }[] = [];
  let cursor: string | undefined;

  do {
    const result = await kv.list({ prefix, cursor, limit: 1000 });
    keys.push(...result.keys.map((k) => ({ name: k.name, expiration: k.expiration })));
    if (result.list_complete) break;
    cursor = result.cursor;
  } while (true);

  return keys;
}

async function getAllNotifKeys(kv: KVNamespace, channel: string): Promise<string[]> {
  return (await getAllNotifKeysWithMeta(kv, channel)).map((k) => k.name);
}

// ─── Notifications ────────────────────────────────────────────────────────────

export async function saveNotification(
  kv: KVNamespace,
  notif: Notification,
  ttlSeconds: number,
): Promise<void> {
  const key = notifKey(notif.channel, notif.createdAt, notif.id);
  await kv.put(key, JSON.stringify(notif), { expirationTtl: ttlSeconds });
}

export async function getNotification(
  kv: KVNamespace,
  channel: string,
  id: string,
): Promise<Notification | null> {
  const allKeys = await getAllNotifKeys(kv, channel);
  const targetKey = allKeys.find((k) => k.endsWith(`:${id}`));
  if (!targetKey) return null;
  const value = await kv.get(targetKey);
  return value ? (JSON.parse(value) as Notification) : null;
}

export async function listNotifications(
  kv: KVNamespace,
  channel: string,
  opts: ListOptions,
): Promise<{ items: Notification[]; cursor?: string; hasMore: boolean }> {
  const prefix = `notif:${channel}:`;

  // Fast path: ascending + no type filter → use KV native list cursor directly
  if (opts.order === 'asc' && !opts.type) {
    const result = await kv.list({ prefix, cursor: opts.cursor, limit: opts.limit });
    const values = await Promise.all(result.keys.map((k) => kv.get(k.name)));
    const items: Notification[] = [];
    for (const v of values) {
      if (v) items.push(JSON.parse(v) as Notification);
    }
    return {
      items,
      cursor: result.list_complete ? undefined : result.cursor,
      hasMore: !result.list_complete,
    };
  }

  // Slow path: desc order or type filter → fetch all keys, process in memory
  let allKeys = await getAllNotifKeys(kv, channel);
  if (opts.order === 'desc') allKeys.reverse();

  // Decode index-based cursor for the in-memory path
  let startIdx = 0;
  if (opts.cursor) {
    try {
      const n = parseInt(atob(opts.cursor), 10);
      if (!isNaN(n) && n >= 0) startIdx = n;
    } catch {
      // invalid cursor — start from beginning
    }
  }

  // Type-filtered path: scan sequentially from startIdx
  if (opts.type) {
    const items: Notification[] = [];
    let i = startIdx;

    for (; i < allKeys.length && items.length < opts.limit; i++) {
      const v = await kv.get(allKeys[i]);
      if (v) {
        const notif = JSON.parse(v) as Notification;
        if (notif.type === opts.type) items.push(notif);
      }
    }

    const hasMore = i < allKeys.length;
    return {
      items,
      cursor: hasMore ? btoa(String(i)) : undefined,
      hasMore,
    };
  }

  // Desc + no type filter: slice keys, batch-fetch values
  const pageKeys = allKeys.slice(startIdx, startIdx + opts.limit);
  const hasMore = startIdx + opts.limit < allKeys.length;
  const items: Notification[] = [];

  for (let i = 0; i < pageKeys.length; i += 25) {
    const batch = pageKeys.slice(i, i + 25);
    const values = await Promise.all(batch.map((k) => kv.get(k)));
    for (const v of values) {
      if (v) items.push(JSON.parse(v) as Notification);
    }
  }

  return {
    items,
    cursor: hasMore ? btoa(String(startIdx + opts.limit)) : undefined,
    hasMore,
  };
}

export async function deleteNotification(
  kv: KVNamespace,
  channel: string,
  id: string,
): Promise<boolean> {
  const allKeys = await getAllNotifKeys(kv, channel);
  const targetKey = allKeys.find((k) => k.endsWith(`:${id}`));
  if (!targetKey) return false;
  await kv.delete(targetKey);
  return true;
}

export async function deleteAllForChannel(kv: KVNamespace, channel: string): Promise<number> {
  const prefix = `notif:${channel}:`;
  let total = 0;
  let cursor: string | undefined;

  do {
    const result = await kv.list({ prefix, cursor, limit: 1000 });
    const keys = result.keys.map((k) => k.name);

    for (let i = 0; i < keys.length; i += 25) {
      await Promise.all(keys.slice(i, i + 25).map((k) => kv.delete(k)));
    }
    total += keys.length;

    if (result.list_complete) break;
    cursor = result.cursor;
  } while (true);

  return total;
}

export async function updateNotification(
  kv: KVNamespace,
  channel: string,
  id: string,
  patch: {
    title?: string;
    body?: string;
    type?: 'info' | 'success' | 'warning' | 'error';
    data?: Record<string, unknown> | null;
  },
): Promise<Notification | null> {
  const allKeys = await getAllNotifKeysWithMeta(kv, channel);
  const target = allKeys.find((k) => k.name.endsWith(`:${id}`));
  if (!target) return null;

  const value = await kv.get(target.name);
  if (!value) return null;

  const notif = JSON.parse(value) as Notification;

  if (patch.title !== undefined) notif.title = patch.title;
  if (patch.body !== undefined) notif.body = patch.body;
  if (patch.type !== undefined) notif.type = patch.type;
  if ('data' in patch) {
    if (patch.data === null) {
      delete notif.data;
    } else if (patch.data !== undefined) {
      notif.data = patch.data;
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const remainingTtl = target.expiration !== undefined ? target.expiration - now : undefined;

  if (remainingTtl !== undefined && remainingTtl > 0) {
    await kv.put(target.name, JSON.stringify(notif), { expirationTtl: remainingTtl });
  } else {
    await kv.put(target.name, JSON.stringify(notif));
  }

  return notif;
}

export async function enforceChannelLimit(
  kv: KVNamespace,
  channel: string,
  maxCount: number,
): Promise<void> {
  const allKeys = await getAllNotifKeys(kv, channel); // ascending → oldest first
  if (allKeys.length <= maxCount) return;

  const excess = allKeys.slice(0, allKeys.length - maxCount);
  for (let i = 0; i < excess.length; i += 25) {
    await Promise.all(excess.slice(i, i + 25).map((k) => kv.delete(k)));
  }
}

// ─── Channels ─────────────────────────────────────────────────────────────────

export async function getChannel(kv: KVNamespace, name: string): Promise<Channel | null> {
  const value = await kv.get(channelKey(name));
  return value ? (JSON.parse(value) as Channel) : null;
}

export async function upsertChannel(kv: KVNamespace, name: string): Promise<Channel> {
  const existing = await getChannel(kv, name);
  if (existing) return existing;

  const channel: Channel = { name, createdAt: Date.now(), totalSent: 0 };
  await kv.put(channelKey(name), JSON.stringify(channel));
  return channel;
}

export async function incrementChannelCounter(kv: KVNamespace, name: string): Promise<void> {
  const channel = await getChannel(kv, name);
  if (!channel) return;
  channel.totalSent++;
  await kv.put(channelKey(name), JSON.stringify(channel));
}

export async function listChannels(kv: KVNamespace): Promise<Channel[]> {
  const channels: Channel[] = [];
  let cursor: string | undefined;

  do {
    const result = await kv.list({ prefix: 'channel:', cursor, limit: 1000 });
    const values = await Promise.all(result.keys.map((k) => kv.get(k.name)));
    for (const v of values) {
      if (v) channels.push(JSON.parse(v) as Channel);
    }
    if (result.list_complete) break;
    cursor = result.cursor;
  } while (true);

  return channels;
}

export async function deleteChannel(kv: KVNamespace, name: string): Promise<number> {
  const removed = await deleteAllForChannel(kv, name);
  await kv.delete(channelKey(name));
  return removed;
}

export async function getChannelStats(
  kv: KVNamespace,
  channel: string,
): Promise<{ total: number; byType: Record<string, number> }> {
  const byType: Record<string, number> = { info: 0, success: 0, warning: 0, error: 0 };
  let total = 0;
  const prefix = `notif:${channel}:`;
  let cursor: string | undefined;

  do {
    const result = await kv.list({ prefix, cursor, limit: 1000 });
    const values = await Promise.all(result.keys.map((k) => kv.get(k.name)));

    for (const v of values) {
      if (v) {
        const notif = JSON.parse(v) as Notification;
        total++;
        byType[notif.type] = (byType[notif.type] ?? 0) + 1;
      }
    }

    if (result.list_complete) break;
    cursor = result.cursor;
  } while (true);

  return { total, byType };
}
