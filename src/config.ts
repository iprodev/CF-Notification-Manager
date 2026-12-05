export const VERSION = '2.1.0';

export interface Config {
  uiUsername: string;
  uiPassword: string;
  apiKey: string;
  maxPerChannel: number;
  defaultTtlSeconds: number;
  maxTtlSeconds: number;
  sessionTtlSeconds: number;
  minPollIntervalSeconds: number;
  publicRateLimitPerMinute: number;
  adminCorsOrigins: string[];
}

/** Secrets are not part of the generated `Env` type (they live in `.dev.vars` / `wrangler secret`). */
interface Secrets {
  UI_PASSWORD?: string;
  API_KEY?: string;
}

/** Minimum length for UI_PASSWORD and API_KEY; shorter values are treated as "not configured". */
export const MIN_SECRET_LENGTH = 8;
export const MIN_TTL_SECONDS = 60;

function int(value: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

export function getConfig(env: Env): Config {
  const secrets = env as unknown as Secrets;
  const maxTtlSeconds = int(env.MAX_TTL_SECONDS, 2_592_000, MIN_TTL_SECONDS, 365 * 86_400);
  return {
    uiUsername: (env.UI_USERNAME ?? '').trim(),
    uiPassword: secrets.UI_PASSWORD ?? '',
    apiKey: secrets.API_KEY ?? '',
    maxPerChannel: int(env.MAX_NOTIFICATIONS_PER_CHANNEL, 1000, 1, 100_000),
    defaultTtlSeconds: int(env.DEFAULT_TTL_SECONDS, 604_800, MIN_TTL_SECONDS, maxTtlSeconds),
    maxTtlSeconds,
    sessionTtlSeconds: int(env.SESSION_TTL_SECONDS, 43_200, 300, 30 * 86_400),
    minPollIntervalSeconds: int(env.MIN_POLL_INTERVAL_SECONDS, 60, 5, 86_400),
    publicRateLimitPerMinute: int(env.PUBLIC_RATE_LIMIT_PER_MINUTE, 120, 1, 100_000),
    adminCorsOrigins: (env.ADMIN_CORS_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

export function uiLoginEnabled(cfg: Config): boolean {
  return cfg.uiUsername.length > 0 && cfg.uiPassword.length >= MIN_SECRET_LENGTH;
}

export function apiKeyEnabled(cfg: Config): boolean {
  return cfg.apiKey.length >= MIN_SECRET_LENGTH;
}
