import { createRequire } from 'node:module';
import pino, { type Logger, type LoggerOptions } from 'pino';

const require = createRequire(import.meta.url);

export type AppLogger = Logger;

export interface CreateLoggerOptions {
  level?: string;
  pretty?: boolean;
  name?: string;
}

function canUsePinoPretty(): boolean {
  try {
    require.resolve('pino-pretty');
    return true;
  } catch {
    return false;
  }
}

export function createLogger(options: CreateLoggerOptions = {}): AppLogger {
  const level = options.level ?? 'info';
  const usePretty =
    options.pretty ??
    (process.env.NODE_ENV !== 'production' && !process.env.VITEST && Boolean(process.stdout.isTTY));

  const pinoOpts: LoggerOptions = {
    name: options.name ?? 'telegram-data-assistant',
    level,
    redact: {
      paths: ['botToken', 'token', 'req.headers["x-telegram-bot-api-secret-token"]', '*.BOT_TOKEN'],
      censor: '[REDACTED]',
    },
  };

  if (usePretty && level !== 'silent' && canUsePinoPretty()) {
    pinoOpts.transport = {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'SYS:HH:MM:ss.l',
        ignore: 'pid,hostname',
      },
    };
  }

  return pino(pinoOpts);
}
