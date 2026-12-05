import { env, exports } from 'cloudflare:workers';
import { expect } from 'vitest';

export const API_KEY = 'test-api-key-123';
export const UI_USER = 'admin';
export const UI_PASS = 'test-password-123';

export interface CallOptions {
  body?: unknown;
  token?: string | null;
  headers?: Record<string, string>;
  ip?: string;
}

export interface CallResult {
  status: number;
  headers: Headers;
  json: any;
  text: string;
}

export async function call(method: string, path: string, opts: CallOptions = {}): Promise<CallResult> {
  const headers: Record<string, string> = { ...opts.headers };
  const token = opts.token === undefined ? API_KEY : opts.token;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (opts.ip) headers['CF-Connecting-IP'] = opts.ip;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] ??= 'application/json';
    body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  }
  const res = await (exports as unknown as { default: Fetcher }).default.fetch(`https://test.local${path}`, {
    method,
    headers,
    body,
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, json, text };
}

let counter = 0;
export function uniq(prefix = 'ch'): string {
  counter++;
  return `${prefix}-${Date.now().toString(36)}-${counter}`;
}

export async function send(channel: string, extra: Record<string, unknown> = {}) {
  const res = await call('POST', '/notify', { body: { channel, title: 'Title', body: 'Body', ...extra } });
  if (res.status !== 201) throw new Error(`send failed: ${res.status} ${res.text}`);
  return res.json.data;
}

export function hubStub(): DurableObjectStub<import('../src/hub').NotificationHub> {
  return env.HUB.getByName('main') as unknown as DurableObjectStub<import('../src/hub').NotificationHub>;
}

export interface Live {
  ws: WebSocket;
  closed: Promise<{ code: number; reason: string }>;
  next(timeoutMs?: number): Promise<any>;
  none(waitMs?: number): Promise<void>;
}

export async function connect(query: string, headers: Record<string, string> = {}): Promise<Live> {
  const res = await (exports as unknown as { default: Fetcher }).default.fetch(`https://test.local/ws?${query}`, {
    headers: { Upgrade: 'websocket', ...headers },
  });
  if (res.status !== 101) throw new Error(`WebSocket refused: ${res.status} ${await res.text()}`);
  const ws = res.webSocket!;
  ws.accept();
  const queue: any[] = [];
  const waiters: ((m: any) => void)[] = [];
  ws.addEventListener('message', (e) => {
    const msg = typeof e.data === 'string' && e.data !== 'pong' ? JSON.parse(e.data) : e.data;
    const w = waiters.shift();
    if (w) w(msg);
    else queue.push(msg);
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.addEventListener('close', (e) => resolve({ code: e.code, reason: e.reason })),
  );
  return {
    ws,
    closed,
    next(timeoutMs = 2000) {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('no message')), timeoutMs);
        waiters.push((m) => {
          clearTimeout(t);
          resolve(m);
        });
      });
    },
    async none(waitMs = 150) {
      await new Promise((r) => setTimeout(r, waitMs));
      expect(queue).toHaveLength(0);
    },
  };
}
