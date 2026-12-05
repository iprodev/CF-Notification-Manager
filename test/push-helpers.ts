import { runInDurableObject } from 'cloudflare:test';
import { vi } from 'vitest';
import type { NotificationHub } from '../src/hub';
import type { PushService } from '../src/push/service';
import { hubStub } from './helpers';

export interface Sent {
  url: string;
  headers: Headers;
  body: Uint8Array;
  json?: any;
}

/** Replaces outgoing HTTP of the Durable Object and the Worker. */
export function mockOutbound(handler: (req: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const body = new Uint8Array(await req.arrayBuffer());
    const entry: Sent = { url: req.url, headers: req.headers, body };
    if (req.headers.get('content-type')?.includes('json')) entry.json = JSON.parse(new TextDecoder().decode(body));
    sent.push(entry);
    return handler(entry);
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation(impl as typeof fetch);
  return { sent, impl };
}

export async function withPush<T>(fn: (push: PushService) => Promise<T> | T): Promise<T> {
  return runInDurableObject(hubStub(), async (instance: NotificationHub) =>
    fn((instance as unknown as { push: PushService }).push),
  );
}

/**
 * Mocks outgoing HTTP for the Worker and the Durable Object. Install it before publishing:
 * the hub's alarm also delivers on its own, as it does in production.
 */
export async function outbound(handler: (req: Sent) => Response | Promise<Response>) {
  const mock = mockOutbound(handler);
  await withPush((push) => {
    push.fetch = mock.impl as typeof fetch;
  });
  return mock;
}

/** Runs deliveries (as the alarm does) until nothing is due at `now`. */
export async function deliver(now = Date.now()) {
  for (let i = 0; i < 20; i++) {
    const r = await withPush((push) => push.deliver(now));
    const due = await withPush((push) => push.nextDueAt(now));
    if (r.attempted === 0 && (due === null || due > now)) break;
  }
}
