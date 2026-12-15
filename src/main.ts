import { createBot } from './bot/createBot.js';
import { syncDefaultCommands, syncUserCommands } from './bot/menu.js';
import { createSystemClock } from './clock.js';
import { loadConfig } from './config.js';
import { openDatabase } from './db/index.js';
import { acquireInstanceLock } from './db/lock.js';
import { runMigrations } from './db/migrate.js';
import { closeHttpServer, createHttpServer, listenHttpServer } from './http/health.js';
import { JobScheduler } from './jobs/scheduler.js';
import { createLogger } from './logger.js';
import { runSimulator } from './simulate.js';

async function main(): Promise<void> {
  const isProdEnv = process.env.NODE_ENV?.trim().toLowerCase() === 'production';
  const config = loadConfig({ requireToken: isProdEnv });

  if (!config.botToken) {
    if (config.isProduction) {
      throw new Error('BOT_TOKEN is required when NODE_ENV=production. Refusing to start offline simulator.');
    }
    console.log('No BOT_TOKEN set (non-production) — starting in offline simulator mode.');
    await runSimulator(process.argv.slice(2));
    return;
  }

  const logger = createLogger({ level: config.logLevel });
  const clock = createSystemClock();
  const instanceLock = acquireInstanceLock(config.databasePath);
  process.once('exit', () => instanceLock.release());
  const db = openDatabase(config.databasePath);
  const mig = runMigrations(db, undefined, clock.nowMs());
  logger.info(
    {
      databasePath: config.databasePath,
      migrationsApplied: mig.applied.length,
      provider: config.provider,
      demoMode: config.demoMode,
      mode: config.webhookUrl ? 'webhook' : 'polling',
    },
    'Telegram Data Assistant initializing',
  );

  const { bot, container } = createBot({
    token: config.botToken,
    db,
    config,
    clock,
    logger,
  });

  const scheduler = new JobScheduler(container, bot.api);
  container.onSimulatePriceChange = async () => {
    await scheduler.runPollAndAlerts();
    await scheduler.runOutbox();
  };

  let webhookPath: string | undefined;
  if (config.webhookUrl) {
    webhookPath = new URL(config.webhookUrl).pathname || '/webhook';
  }

  const server = createHttpServer({
    container,
    bot,
    webhookPath,
    webhookSecret: config.webhookSecret,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal, exitCode }, 'Shutting down gracefully…');

    const forceTimer = setTimeout(() => {
      logger.error('Graceful shutdown timed out; forcing exit');
      process.exit(exitCode || 1);
    }, 12_000);
    forceTimer.unref();

    try {
      await closeHttpServer(server);
    } catch (err) {
      logger.warn({ err }, 'Error closing HTTP server');
    }

    try {
      if (bot.isRunning()) {
        await bot.stop();
      }
    } catch (err) {
      logger.warn({ err }, 'Error stopping bot polling');
    }

    try {
      await scheduler.stop(10_000);
    } catch (err) {
      logger.warn({ err }, 'Error stopping scheduler');
    }

    try {
      if (db.open) db.close();
    } catch (err) {
      logger.warn({ err }, 'Error closing database');
    }

    instanceLock.release();
    clearTimeout(forceTimer);
    logger.info('Shutdown complete');
    process.exit(exitCode);
  };

  process.on('SIGINT', () => void shutdown('SIGINT', 0));
  process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
  process.on('unhandledRejection', (reason) => {
    logger.fatal({ err: reason }, 'Unhandled promise rejection');
    void shutdown('unhandledRejection', 1);
  });
  process.on('uncaughtException', (err) => {
    logger.fatal({ err }, 'Uncaught exception');
    void shutdown('uncaughtException', 1);
  });

  const boundPort = await listenHttpServer(server, config.port, '0.0.0.0');
  logger.info({ port: boundPort, webhookPath: webhookPath ?? null }, 'HTTP server listening');

  // Register default + owner command menus (non-fatal if Telegram API rejects temporarily)
  await syncDefaultCommands(bot.api, logger);
  await syncUserCommands(bot.api, config.ownerTelegramId, 'owner', container.simulateEnabled, logger);

  // Start scheduler & run initial poll in background (so unreachable live API does not block startup)
  scheduler.start();
  void scheduler.runPollAndAlerts();

  container.events.info('system.started', 'Bot started', {
    data: { mode: config.webhookUrl ? 'webhook' : 'polling', provider: config.provider, port: boundPort },
  });

  if (config.webhookUrl && config.webhookSecret) {
    await bot.init();
    await bot.api.setWebhook(config.webhookUrl, {
      secret_token: config.webhookSecret,
    });
    logger.info({ webhookUrl: config.webhookUrl }, 'Webhook registered');
  } else {
    await bot.api.deleteWebhook({ drop_pending_updates: false });
    await bot.start({
      onStart: (info) => {
        logger.info({ username: info.username, id: info.id }, 'Bot polling started');
      },
    });
  }
}

main().catch((err: unknown) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
