import type { Context } from 'hono';
import type { Config } from './config';
import type { NotificationHub } from './hub';

export interface AuthInfo {
  via: 'api_key' | 'session';
  /** Session expiry (Unix ms); null for API keys. */
  expiresAt: number | null;
  tokenHash?: string;
}

export type AppEnv = {
  Bindings: Env;
  Variables: {
    cfg: Config;
    auth: AuthInfo;
  };
};

export type AppContext = Context<AppEnv>;

export const HUB_NAME = 'main';

/** RPC methods of the hub, typed with their plain return types. */
export type HubClient = Pick<
  NotificationHub,
  | 'createChannel'
  | 'listChannels'
  | 'getChannel'
  | 'clearChannel'
  | 'deleteChannel'
  | 'publish'
  | 'getNotification'
  | 'listNotifications'
  | 'updateNotification'
  | 'deleteNotification'
  | 'feed'
  | 'login'
  | 'validateSession'
  | 'revokeSession'
  | 'fetch'
>;

export function hub(env: Env): HubClient {
  return env.HUB.getByName(HUB_NAME) as unknown as HubClient;
}
