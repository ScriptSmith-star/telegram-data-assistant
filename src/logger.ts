import { createRequire } from 'node:module';
import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import { redactText, redactUnknown } from './redact.js';

const require = createRequire(import.meta.url);

export type AppLogger = Logger;

export interface CreateLoggerOptions {
  level?: string;
  pretty?: boolean;
  name?: string;
  destination?: DestinationStream;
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
  const envLower = process.env.NODE_ENV?.trim().toLowerCase();
  const isStrict = envLower === 'production' || envLower === 'staging';
  const usePretty =
    options.destination === undefined &&
    (options.pretty ?? (!isStrict && !process.env.VITEST && Boolean(process.stdout.isTTY)));

  const pinoOpts: LoggerOptions = {
    name: options.name ?? 'telegram-data-assistant',
    level,
    redact: {
      paths: [
        'botToken',
        'bot_token',
        'token',
        'apiKey',
        'api_key',
        'authorization',
        'webhookSecret',
        'webhook_secret',
        'sessionSecret',
        'session_secret',
        'password',
        'secret',
        'req.headers["x-telegram-bot-api-secret-token"]',
        'req.headers["x-api-key"]',
        'req.headers.authorization',
        'req.headers.cookie',
        'headers["x-telegram-bot-api-secret-token"]',
        'headers["x-api-key"]',
        'headers.authorization',
        'headers.cookie',
        '*.BOT_TOKEN',
        '*.WEBHOOK_SECRET',
        '*.API_KEY',
        '*.botToken',
        '*.apiKey',
        '*.webhookSecret',
        '*.authorization',
        '*.password',
        '*.secret',
      ],
      censor: '[REDACTED]',
    },
    serializers: {
      err: (err: unknown) => {
        if (err instanceof Error) {
          const serialized = pino.stdSerializers.err(err) as unknown as Record<string, unknown>;
          return redactUnknown(serialized);
        }
        return redactUnknown(err);
      },
    },
    formatters: {
      log: (obj: Record<string, unknown>) => redactUnknown(obj) as Record<string, unknown>,
    },
    hooks: {
      logMethod(inputArgs, method) {
        const sanitized = inputArgs.map((arg) => (typeof arg === 'string' ? redactText(arg) : redactUnknown(arg)));
        return method.apply(this, sanitized as Parameters<typeof method>);
      },
    },
  };

  if (options.destination) {
    return pino(pinoOpts, options.destination);
  }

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
