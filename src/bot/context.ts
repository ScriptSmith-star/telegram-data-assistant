import { type Api, type Context } from 'grammy';
import { type Clock } from '../clock.js';
import { type AppConfig } from '../config.js';
import { type Repos } from '../db/repos/index.js';
import { type UserRow } from '../db/types.js';
import { type AppLogger } from '../logger.js';
import { type AccessService } from '../services/access.js';
import { type AlertsService } from '../services/alerts.js';
import { type DigestService } from '../services/digest.js';
import { type EventsService } from '../services/events.js';
import { type ImportSessionStore } from '../services/importer.js';
import { type MockMarketProvider } from '../services/market/mockProvider.js';
import { type ResilientMarketProvider } from '../services/market/resilientProvider.js';
import { type OutboxService } from '../services/notifications.js';

export type FileDownloader = (api: Api, fileId: string) => Promise<Buffer>;

export interface BotContainer {
  config: AppConfig;
  clock: Clock;
  logger: AppLogger;
  repos: Repos;
  events: EventsService;
  outbox: OutboxService;
  access: AccessService;
  provider: ResilientMarketProvider;
  mockProvider?: MockMarketProvider;
  alerts: AlertsService;
  digest: DigestService;
  importStore: ImportSessionStore;
  startedAtMs: number;
  simulateEnabled: boolean;
  downloadFile?: FileDownloader;
  onSimulatePriceChange?: () => Promise<void>;
}

export interface BotContext extends Context {
  container: BotContainer;
  correlationId: string;
  requestStartedAt: number;
  log: AppLogger;
  commandName?: string;
  commandFailed?: boolean;
  dbUser?: UserRow;
}

export function extractCommandName(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const match = /^\/([A-Za-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s|$)/.exec(text.trimStart());
  return match?.[1]?.toLowerCase();
}
