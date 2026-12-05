/**
 * Firebase Cloud Messaging (HTTP v1) for native apps: Android, iOS (through APNs) and
 * Flutter. Authenticates with a service account (OAuth 2.0 JWT bearer, RS256), using
 * only WebCrypto.
 */
import { base64UrlEncode } from '../lib/crypto';
import type { Notification } from '../types';
import type { PushOutcome } from './webpush';

const encoder = new TextEncoder();
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';

export type DevicePlatform = 'android' | 'ios' | 'web';
export type FcmOutcome = PushOutcome | { status: 'auth'; detail: string };

export interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface AccessToken {
  token: string;
  expiresAt: number;
  email: string;
}

/** Parses the service account JSON from the FCM_SERVICE_ACCOUNT secret; null when it is not usable. */
export function parseServiceAccount(raw: string): ServiceAccount | null {
  if (!raw.trim()) return null;
  try {
    const sa = JSON.parse(raw) as Partial<ServiceAccount>;
    if (
      typeof sa.project_id === 'string' &&
      typeof sa.client_email === 'string' &&
      typeof sa.private_key === 'string' &&
      sa.private_key.includes('PRIVATE KEY')
    ) {
      return sa as ServiceAccount;
    }
  } catch {
    /* not JSON */
  }
  return null;
}

function pemToDer(pem: string): Uint8Array {
  const b64 = pem
    .replace(/\\n/g, '\n')
    .replace(/-----[^-]+-----/g, '')
    .replace(/\s+/g, '');
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** The signed JWT that is exchanged for an access token. */
export async function serviceAccountAssertion(sa: ServiceAccount, now = Date.now()): Promise<string> {
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToDer(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const iat = Math.floor(now / 1000);
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = base64UrlEncode(
    encoder.encode(
      JSON.stringify({
        iss: sa.client_email,
        scope: SCOPE,
        aud: sa.token_uri ?? DEFAULT_TOKEN_URI,
        iat,
        exp: iat + 3600,
      }),
    ),
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(`${header}.${claims}`));
  return `${header}.${claims}.${base64UrlEncode(new Uint8Array(sig))}`;
}

export async function fetchAccessToken(
  sa: ServiceAccount,
  fetchFn: typeof fetch,
  now = Date.now(),
): Promise<AccessToken> {
  const res = await fetchFn(sa.token_uri ?? DEFAULT_TOKEN_URI, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: await serviceAccountAssertion(sa, now),
    }),
  });
  const json = (await res.json().catch(() => null)) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
  } | null;
  if (!res.ok || !json?.access_token) {
    throw new Error(`FCM auth failed: HTTP ${res.status} ${json?.error ?? ''}`.trim());
  }
  return { token: json.access_token, expiresAt: now + (json.expires_in ?? 3600) * 1000, email: sa.client_email };
}

/** One FCM message: a visible notification plus the same fields as data for the app. */
export function fcmMessage(token: string, platform: DevicePlatform, n: Notification, now = Date.now()): object {
  const ttl = Math.max(0, Math.min(Math.floor((n.expiresAt - now) / 1000), 2_419_200));
  const urgent = n.type === 'error' || n.type === 'warning';
  const body = n.bodyText.length > 1000 ? `${n.bodyText.slice(0, 1000)}…` : n.bodyText;
  const message: Record<string, unknown> = {
    token,
    notification: { title: n.title, body },
    // Data values must be strings.
    data: { id: n.id, channel: n.channel, type: n.type, url: n.url ?? '', createdAt: String(n.createdAt) },
    android: { priority: urgent ? 'HIGH' : 'NORMAL', ttl: `${ttl}s`, notification: { tag: n.id } },
    apns: {
      headers: { 'apns-priority': urgent ? '10' : '5', 'apns-expiration': String(Math.floor(n.expiresAt / 1000)) },
      payload: { aps: { 'thread-id': n.channel, sound: 'default' } },
    },
  };
  if (platform === 'web') {
    message.webpush = {
      headers: { TTL: String(ttl), Urgency: urgent ? 'high' : 'normal' },
      ...(n.url?.startsWith('https://') ? { fcm_options: { link: n.url } } : {}),
    };
  }
  return { message };
}

interface FcmErrorBody {
  error?: { code?: number; message?: string; status?: string; details?: { '@type'?: string; errorCode?: string }[] };
}

export async function sendFcm(
  projectId: string,
  accessToken: string,
  message: object,
  fetchFn: typeof fetch,
): Promise<FcmOutcome> {
  let res: Response;
  try {
    res = await fetchFn(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(message),
    });
  } catch (err) {
    return { status: 'retry', detail: `network: ${String(err)}` };
  }
  if (res.ok) {
    await res.body?.cancel().catch(() => {});
    return { status: 'sent' };
  }
  const json = (await res.json().catch(() => ({}))) as FcmErrorBody;
  const code = json.error?.details?.find((d) => d.errorCode)?.errorCode ?? json.error?.status ?? '';
  const detail = `HTTP ${res.status} ${code} ${json.error?.message ?? ''}`.trim();
  const retryAfter = Number(res.headers.get('retry-after'));
  if (res.status === 401) return { status: 'auth', detail };
  if (code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH' || res.status === 404) return { status: 'gone', detail };
  if (code === 'INVALID_ARGUMENT' && /registration token/i.test(json.error?.message ?? '')) {
    return { status: 'gone', detail };
  }
  if (
    res.status === 429 ||
    res.status >= 500 ||
    code === 'QUOTA_EXCEEDED' ||
    code === 'UNAVAILABLE' ||
    code === 'INTERNAL'
  ) {
    return { status: 'retry', detail, retryAfterSeconds: retryAfter > 0 ? retryAfter : undefined };
  }
  return { status: 'failed', detail };
}
