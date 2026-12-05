import { env, exports } from 'cloudflare:workers';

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
