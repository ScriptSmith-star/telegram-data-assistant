import { autoRetry } from '@grammyjs/auto-retry';
import { apiThrottler } from '@grammyjs/transformer-throttler';
import { Bot } from 'grammy';
import { type Clock, createSystemClock } from '../clock.js';
import { type AppConfig } from '../config.js';
import { type AppDatabase } from '../db/index.js';
import { createRepos } from '../db/repos/index.js';
import { type AppLogger, createLogger } from '../logger.js';
import { redactText } from '../redact.js';
import { AccessService } from '../services/access.js';
import { AlertsService } from '../services/alerts.js';
import { DigestService } from '../services/digest.js';
import { EventsService } from '../services/events.js';
import { ImportSessionStore } from '../services/importer.js';
import { LiveMarketProvider } from '../services/market/liveProvider.js';
import { MockMarketProvider } from '../services/market/mockProvider.js';
import { ResilientMarketProvider } from '../services/market/resilientProvider.js';
import { type MarketProvider } from '../services/market/types.js';
import { OutboxService } from '../services/notifications.js';
import { registerCallbacks } from './callbacks/index.js';
import { registerAccountCommands } from './commands/account.js';
import { registerAdminOpsCommands } from './commands/adminOps.js';
import { registerAdminUserCommands } from './commands/adminUsers.js';
import { registerAlertCommands } from './commands/alerts.js';
import { registerHelpCommands } from './commands/help.js';
import { registerImportCommands } from './commands/importer.js';
import { registerMarketCommands } from './commands/market.js';
import { registerReportCommands } from './commands/reports.js';
import { registerStartCommands } from './commands/start.js';
import { type BotContainer, type BotContext, type FileDownloader } from './context.js';
import { replyHtml } from './format/html.js';
import { messages } from './messages.js';
import { createAuthMiddleware } from './middleware/auth.js';
import { createErrorBoundaryMiddleware, handleBotError } from './middleware/errorBoundary.js';
import { createRateLimitMiddleware } from './middleware/rateLimit.js';
import { createRequestContextMiddleware } from './middleware/requestContext.js';
import { createSequentializeMiddleware } from './middleware/sequentialize.js';
import { createUpdateDedupeMiddleware } from './middleware/updateDedupe.js';
import { FAKE_BOT_INFO, type MockTelegramTransport } from './transport.js';

export interface CreateBotOptions {
  token?: string;
  db: AppDatabase;
  config: AppConfig;
  provider?: MarketProvider;
  clock?: Clock;
  logger?: AppLogger;
  transport?: MockTelegramTransport;
  downloadFile?: FileDownloader;
  registerExtra?: (bot: Bot<BotContext>, container: BotContainer) => void;
}

export interface CreatedBot {
  bot: Bot<BotContext>;
  container: BotContainer;
}

export function createTelegramFileDownloader(token: string, maxBytes: number): FileDownloader {
  return async (api, fileId) => {
    const file = await api.getFile(fileId);
    if (!file.file_path) {
      throw new Error('Telegram did not return a file_path');
    }
    if (file.file_size !== undefined && file.file_size > maxBytes) {
      throw new Error(`FILE_TOO_LARGE:${file.file_size}`);
    }
    const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    } catch (err) {
      throw new Error(redactText(`Failed to download Telegram file: ${err instanceof Error ? err.message : String(err)}`));
    }
    if (!res.ok) {
      throw new Error(`Failed to download Telegram file (HTTP ${res.status})`);
    }
    const arr = await res.arrayBuffer();
    const buf = Buffer.from(arr);
    if (buf.length > maxBytes) {
      throw new Error(`FILE_TOO_LARGE:${buf.length}`);
    }
    return buf;
  };
}

export function createBot(options: CreateBotOptions): CreatedBot {
  const clock = options.clock ?? createSystemClock();
  const logger = options.logger ?? createLogger({ level: options.config.logLevel });
  const repos = createRepos(options.db);
  const events = new EventsService(repos.events, logger, clock);
  const outbox = new OutboxService(repos, events, clock);
  const access = new AccessService(repos, events, outbox, options.config, clock);

  // Bootstrap owner row at startup so system alerts (errors, access requests) always have a valid FK target.
  access.ensureOwner();

  const token = options.token ?? options.config.botToken ?? '000000:OFFLINE_MOCK_TOKEN';
  const bot = new Bot<BotContext>(token, {
    botInfo: options.transport ? FAKE_BOT_INFO : undefined,
  });

  if (options.transport) {
    bot.api.config.use(options.transport.transformer);
  } else {
    bot.api.config.use(autoRetry({ maxRetryAttempts: 2, maxDelaySeconds: 10 }));
    bot.api.config.use(apiThrottler());
  }

  const downloadFile: FileDownloader | undefined =
    options.downloadFile ??
    (options.transport
      ? async (api, fileId) => {
          const file = await api.getFile(fileId);
          if (!file.file_path) throw new Error('Missing mock file_path');
          return options.transport!.downloadFile(file.file_path);
        }
      : createTelegramFileDownloader(token, 1_048_576));

  let provider: ResilientMarketProvider;
  let mockProvider: MockMarketProvider | undefined;
  if (options.provider instanceof ResilientMarketProvider) {
    provider = options.provider;
    if (provider.inner instanceof MockMarketProvider) {
      mockProvider = provider.inner;
    }
  } else {
    const inner =
      options.provider ??
      (options.config.provider === 'live'
        ? new LiveMarketProvider(clock, repos.prices)
        : new MockMarketProvider(clock));
    if (inner instanceof MockMarketProvider) {
      mockProvider = inner;
    }
    provider = new ResilientMarketProvider(inner, repos.prices, events, clock);
  }

  const alerts = new AlertsService(repos, outbox, events, clock);
  const digest = new DigestService(repos, provider, outbox, events, clock);
  const importStore = new ImportSessionStore();

  const container: BotContainer = {
    config: options.config,
    clock,
    logger,
    repos,
    events,
    outbox,
    access,
    provider,
    mockProvider,
    alerts,
    digest,
    importStore,
    startedAtMs: clock.nowMs(),
    simulateEnabled: options.config.demoMode && options.config.provider === 'mock',
    downloadFile,
  };

  // Attach container first (no side effects).
  bot.use(async (ctx, next) => {
    ctx.container = container;
    await next();
  });

  // Exact middleware chain from Section 6:
  // updateDedupe -> requestContext -> errorBoundary -> sequentialize(per chat) -> rateLimit -> auth -> handlers
  bot.use(createUpdateDedupeMiddleware());
  bot.use(createRequestContextMiddleware());
  bot.use(createErrorBoundaryMiddleware());
  bot.use(createSequentializeMiddleware());
  bot.use(createRateLimitMiddleware());
  bot.use(createAuthMiddleware());

  // Core handlers
  registerStartCommands(bot);
  registerHelpCommands(bot);
  registerMarketCommands(bot);
  registerAlertCommands(bot);
  registerReportCommands(bot);
  registerImportCommands(bot);
  registerAccountCommands(bot);
  registerAdminUserCommands(bot);
  registerAdminOpsCommands(bot);

  // Extension hook for tests (e.g. error boundary test)
  options.registerExtra?.(bot, container);

  // Callbacks
  registerCallbacks(bot);

  // Fallback for unknown commands / text from authorized users (never silent).
  bot.on('message', async (ctx) => {
    if (!ctx.dbUser) return;
    await replyHtml(ctx, messages.unknownInput);
  });

  // Global catch for errors escaping middleware.
  bot.catch(async (botErr) => {
    const ctx = botErr.ctx;
    if (ctx && !ctx.container) {
      ctx.container = container;
    }
    if (ctx) {
      await handleBotError(ctx, botErr.error);
    } else {
      logger.error({ err: botErr.error }, 'Unhandled grammY error without context');
    }
  });

  return { bot, container };
}
