import type { Context } from 'hono';
import type { Config } from './config';
import type { NotificationHub } from './hub';

import type { Principal } from './types';

export type AppEnv = {
  Bindings: Env;
  Variables: {
    cfg: Config;
    principal: Principal;
  };
};

export type AppContext = Context<AppEnv>;

export const HUB_NAME = 'main';

/** RPC methods of the hub, typed with their plain return types. */
export type HubClient = Pick<
  NotificationHub,
  | 'deliveryReport'
  | 'recordOpen'
  | 'listWebhooks'
  | 'getWebhook'
  | 'createWebhook'
  | 'updateWebhook'
  | 'deleteWebhook'
  | 'testWebhook'
  | 'putTemplate'
  | 'getTemplate'
  | 'listTemplates'
  | 'deleteTemplate'
  | 'schedule'
  | 'listScheduled'
  | 'getScheduled'
  | 'cancelScheduled'
  | 'subscribeDevice'
  | 'unsubscribeDevice'
  | 'pushPublicKey'
  | 'subscribeWebPush'
  | 'unsubscribeWebPush'
  | 'pushStats'
  | 'linkTelegram'
  | 'subscribeTelegramChat'
  | 'unlinkTelegram'
  | 'unlinkTelegramChat'
  | 'listTelegram'
  | 'setTelegramBot'
  | 'telegramBot'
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
  | 'revokeSession'
  | 'resolveToken'
  | 'createKey'
  | 'listKeys'
  | 'revokeKey'
  | 'setVisibility'
  | 'fetch'
>;

export function hub(env: Env): HubClient {
  return env.HUB.getByName(HUB_NAME) as unknown as HubClient;
}
