/**
 * Web Push (RFC 8030) with VAPID (RFC 8292) and aes128gcm payload encryption
 * (RFC 8188 / RFC 8291), using only WebCrypto.
 */
import { base64UrlDecode, base64UrlEncode } from '../lib/crypto';

const encoder = new TextEncoder();
const RECORD_SIZE = 4096;

export interface VapidKeys {
  /** Uncompressed P-256 point (65 bytes), base64url. This is the applicationServerKey for browsers. */
  publicKey: string;
  privateJwk: JsonWebKey;
}

export interface PushTarget {
  endpoint: string;
  /** User agent public key (base64url, 65 bytes). */
  p256dh: string;
  /** Authentication secret (base64url, 16 bytes). */
  auth: string;
}

export type PushOutcome =
  | { status: 'sent' }
  | { status: 'gone'; detail: string } // the subscription no longer exists: delete it
  | { status: 'retry'; detail: string; retryAfterSeconds?: number }
  | { status: 'failed'; detail: string }; // this message was rejected

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8);
  return new Uint8Array(bits);
}

export async function generateVapidKeys(): Promise<VapidKeys> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  const privateJwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey;
  return { publicKey: base64UrlEncode(raw), privateJwk };
}

/** Checks that a browser subscription's keys are a valid P-256 point and a 16-byte secret. */
export async function validTargetKeys(p256dh: string, auth: string): Promise<boolean> {
  try {
    const pub = base64UrlDecode(p256dh);
    if (pub.length !== 65 || pub[0] !== 4 || base64UrlDecode(auth).length !== 16) return false;
    await crypto.subtle.importKey('raw', pub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    return true;
  } catch {
    return false;
  }
}

/** `Authorization` header value: a signed VAPID JWT plus the public key. */
export async function vapidAuthorization(
  keys: VapidKeys,
  audience: string,
  subject: string,
  now = Date.now(),
): Promise<string> {
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  // Push services accept at most 24 hours; 12 leaves room for clock skew.
  const claims = { aud: audience, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject };
  const body = base64UrlEncode(encoder.encode(JSON.stringify(claims)));
  const key = await crypto.subtle.importKey('jwk', keys.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
  ]);
  // WebCrypto returns the raw r||s signature that JWS (ES256) expects.
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encoder.encode(`${header}.${body}`));
  return `vapid t=${header}.${body}.${base64UrlEncode(new Uint8Array(sig))}, k=${keys.publicKey}`;
}

/**
 * Encrypts a push message for one subscription (RFC 8291, single aes128gcm record).
 * `testing` fixes the sender key pair and salt, only for test vectors.
 */
export async function encryptPayload(
  target: Pick<PushTarget, 'p256dh' | 'auth'>,
  plaintext: Uint8Array,
  testing?: { senderPrivateJwk: JsonWebKey; senderPublic: Uint8Array; salt: Uint8Array },
): Promise<Uint8Array> {
  const uaPublic = base64UrlDecode(target.p256dh);
  const authSecret = base64UrlDecode(target.auth);
  if (plaintext.length > RECORD_SIZE - 17 - 86) throw new Error('push payload too large');

  let senderPrivate: CryptoKey;
  let asPublic: Uint8Array;
  if (testing) {
    senderPrivate = await crypto.subtle.importKey(
      'jwk',
      testing.senderPrivateJwk,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveBits'],
    );
    asPublic = testing.senderPublic;
  } else {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
      'deriveBits',
    ])) as CryptoKeyPair;
    senderPrivate = pair.privateKey;
    asPublic = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  }

  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: uaKey } as SubtleCryptoDeriveKeyAlgorithm,
      senderPrivate,
      256,
    ),
  );

  const keyInfo = concat(encoder.encode('WebPush: info\0'), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const salt = testing?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode('Content-Encoding: nonce\0'), 12);

  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const padded = concat(plaintext, new Uint8Array([2])); // 0x02: last (and only) record, no padding
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, padded));

  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = asPublic.length;
  return concat(header, asPublic, ciphertext);
}

/** Push service hosts that subscriptions may point to (prefix "." matches subdomains). */
export const DEFAULT_PUSH_HOSTS = [
  'fcm.googleapis.com',
  '.push.services.mozilla.com',
  'web.push.apple.com',
  '.notify.windows.com',
];

export function allowedPushEndpoint(endpoint: string, extraHosts: string[] = []): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  return [...DEFAULT_PUSH_HOSTS, ...extraHosts].some((h) => (h.startsWith('.') ? host.endsWith(h) : host === h));
}

function retryAfter(res: Response): number | undefined {
  const v = Number(res.headers.get('retry-after'));
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

/** Sends one encrypted message and classifies the push service's answer. */
export async function sendWebPush(
  target: PushTarget,
  payload: Uint8Array,
  opts: {
    vapid: VapidKeys;
    subject: string;
    ttlSeconds: number;
    urgency: 'low' | 'normal' | 'high';
    fetch: typeof fetch;
    authCache?: Map<string, { value: string; until: number }>;
  },
): Promise<PushOutcome> {
  const audience = new URL(target.endpoint).origin;
  const now = Date.now();
  let authorization = opts.authCache?.get(audience);
  if (!authorization || authorization.until <= now) {
    authorization = { value: await vapidAuthorization(opts.vapid, audience, opts.subject, now), until: now + 3600_000 };
    opts.authCache?.set(audience, authorization);
  }
  const body = await encryptPayload(target, payload);

  let res: Response;
  try {
    res = await opts.fetch(target.endpoint, {
      method: 'POST',
      headers: {
        Authorization: authorization.value,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(Math.max(0, Math.min(Math.floor(opts.ttlSeconds), 2_419_200))),
        Urgency: opts.urgency,
      },
      body,
    });
  } catch (err) {
    return { status: 'retry', detail: `network: ${String(err)}` };
  }
  const detail = `HTTP ${res.status}`;
  // The body is not needed; release the connection.
  await res.body?.cancel().catch(() => {});
  if (res.status >= 200 && res.status < 300) return { status: 'sent' };
  if (res.status === 404 || res.status === 410) return { status: 'gone', detail };
  if (res.status === 429 || res.status >= 500) return { status: 'retry', detail, retryAfterSeconds: retryAfter(res) };
  return { status: 'failed', detail };
}
