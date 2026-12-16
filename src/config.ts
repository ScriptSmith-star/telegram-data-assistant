import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const DEFAULT_SIMULATOR_OWNER_ID = 100_000_001;
export const MIN_WEBHOOK_SECRET_BYTES = 32;
export const MAX_WEBHOOK_SECRET_BYTES = 256;
export const STRICT_NODE_ENVS = new Set(['production', 'staging']);

export function isStrictNodeEnv(rawEnv?: string): boolean {
  if (!rawEnv) return false;
  return STRICT_NODE_ENVS.has(rawEnv.trim().toLowerCase());
}

const PLACEHOLDER_FRAGMENTS = [
  'replace-with',
  'replace_with',
  'changeme',
  'change-me',
  'change_me',
  'your-secret',
  'your_secret',
  'your-token',
  'your_token',
  'example',
  'sample',
  'placeholder',
  'long-random-secret',
  'default-secret',
  'password',
  'offline_mock',
  'offline-mock',
  'demo-token',
  'demo_token',
  'test-token',
  'test_token',
];

const TELEGRAM_WEBHOOK_SECRET_RE = /^[A-Za-z0-9_-]+$/;

export function isPlaceholderOrWeakSecret(value: string, minBytes: number): string | null {
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes < minBytes) {
    return `must be at least ${minBytes} bytes (generate with: openssl rand -hex 32)`;
  }
  if (bytes > MAX_WEBHOOK_SECRET_BYTES) {
    return `must be at most ${MAX_WEBHOOK_SECRET_BYTES} bytes`;
  }
  const lower = value.toLowerCase();
  if (PLACEHOLDER_FRAGMENTS.some((frag) => lower.includes(frag))) {
    return 'must not use a sample or placeholder value';
  }
  if (new Set(value).size < 8) {
    return 'must contain sufficient randomness (at least 8 distinct characters)';
  }
  return null;
}

export function isValidTimeZone(tz: string): boolean {
  if (!tz || tz.length > 100) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const emptyToUndefined = (val: unknown): unknown => {
  if (typeof val === 'string' && val.trim() === '') return undefined;
  return val;
};

const boolFromEnv = z.preprocess((val) => {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes') return true;
    if (lower === 'false' || lower === '0' || lower === 'no') return false;
  }
  return val;
}, z.boolean());

const envSchema = z
  .object({
    NODE_ENV: z.preprocess(emptyToUndefined, z.string().trim().default('development')),
    BOT_TOKEN: z.preprocess(emptyToUndefined, z.string().trim().min(10).optional()),
    OWNER_TELEGRAM_ID: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    ),
    DATABASE_PATH: z.preprocess(emptyToUndefined, z.string().trim().min(1).default('./data/bot.db')),
    PROVIDER: z.preprocess(emptyToUndefined, z.enum(['mock', 'live']).optional()),
    DEMO_MODE: z.preprocess(emptyToUndefined, boolFromEnv.optional()),
    POLL_INTERVAL_SEC: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(5).max(86_400).default(60),
    ),
    DEFAULT_TZ: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .default('UTC')
        .refine(isValidTimeZone, { message: 'DEFAULT_TZ must be a valid IANA time zone' }),
    ),
    LOG_LEVEL: z.preprocess(
      emptyToUndefined,
      z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    ),
    PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(65_535).default(8080)),
    WEBHOOK_URL: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .url()
        .refine((u) => u.startsWith('https://') || u.startsWith('http://'), {
          message: 'WEBHOOK_URL must use https:// (or http://localhost in development)',
        })
        .optional(),
    ),
    WEBHOOK_SECRET: z.preprocess(emptyToUndefined, z.string().trim().optional()),
  })
  .superRefine((data, ctx) => {
    const envLower = data.NODE_ENV.toLowerCase();
    const isStrict = STRICT_NODE_ENVS.has(envLower);

    if (isStrict) {
      if (!data.BOT_TOKEN) {
        ctx.addIssue({
          code: 'custom',
          path: ['BOT_TOKEN'],
          message: `BOT_TOKEN is required when NODE_ENV=${envLower} (offline simulator is disabled in staging and production)`,
        });
      } else {
        const lowerTok = data.BOT_TOKEN.toLowerCase();
        if (PLACEHOLDER_FRAGMENTS.some((frag) => lowerTok.includes(frag))) {
          ctx.addIssue({
            code: 'custom',
            path: ['BOT_TOKEN'],
            message: `BOT_TOKEN must not be a sample or placeholder value when NODE_ENV=${envLower}`,
          });
        } else if (new Set(data.BOT_TOKEN).size < 8) {
          ctx.addIssue({
            code: 'custom',
            path: ['BOT_TOKEN'],
            message: `BOT_TOKEN has insufficient entropy when NODE_ENV=${envLower}`,
          });
        }
      }

      if (data.OWNER_TELEGRAM_ID === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['OWNER_TELEGRAM_ID'],
          message: `OWNER_TELEGRAM_ID is required when NODE_ENV=${envLower}`,
        });
      } else if (data.OWNER_TELEGRAM_ID === DEFAULT_SIMULATOR_OWNER_ID) {
        ctx.addIssue({
          code: 'custom',
          path: ['OWNER_TELEGRAM_ID'],
          message: `OWNER_TELEGRAM_ID must not remain the default simulator ID (${DEFAULT_SIMULATOR_OWNER_ID}) when NODE_ENV=${envLower}`,
        });
      }

      if (data.DEMO_MODE === true) {
        ctx.addIssue({
          code: 'custom',
          path: ['DEMO_MODE'],
          message: `DEMO_MODE=true is not permitted when NODE_ENV=${envLower}`,
        });
      }

      if (data.PROVIDER === 'mock') {
        ctx.addIssue({
          code: 'custom',
          path: ['PROVIDER'],
          message: `PROVIDER=mock is not permitted when NODE_ENV=${envLower}; set PROVIDER=live`,
        });
      }
    }

    if (data.BOT_TOKEN && data.OWNER_TELEGRAM_ID === undefined && !isStrict) {
      ctx.addIssue({
        code: 'custom',
        path: ['OWNER_TELEGRAM_ID'],
        message: 'OWNER_TELEGRAM_ID is required when BOT_TOKEN is set',
      });
    }

    if (data.WEBHOOK_URL) {
      let parsedUrl: URL | null = null;
      try {
        parsedUrl = new URL(data.WEBHOOK_URL);
      } catch {
        parsedUrl = null;
      }

      if (parsedUrl) {
        if (isStrict && parsedUrl.protocol !== 'https:') {
          ctx.addIssue({
            code: 'custom',
            path: ['WEBHOOK_URL'],
            message: `WEBHOOK_URL must use https:// when NODE_ENV=${envLower}`,
          });
        } else if (!isStrict && parsedUrl.protocol === 'http:') {
          const host = parsedUrl.hostname.toLowerCase();
          if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
            ctx.addIssue({
              code: 'custom',
              path: ['WEBHOOK_URL'],
              message: 'HTTP webhook URLs are only allowed for localhost/127.0.0.1 in development; use https:// otherwise',
            });
          }
        }

        const hostLower = parsedUrl.hostname.toLowerCase();
        if (isStrict && (hostLower === 'example.com' || hostLower.endsWith('.example.com'))) {
          ctx.addIssue({
            code: 'custom',
            path: ['WEBHOOK_URL'],
            message: `WEBHOOK_URL must not use an example.com placeholder host when NODE_ENV=${envLower}`,
          });
        }

        if (parsedUrl.pathname === '/health') {
          ctx.addIssue({
            code: 'custom',
            path: ['WEBHOOK_URL'],
            message: 'WEBHOOK_URL path must not collide with /health',
          });
        }
      }

      if (!data.WEBHOOK_SECRET) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBHOOK_SECRET'],
          message: `WEBHOOK_SECRET (min ${MIN_WEBHOOK_SECRET_BYTES} bytes) is required when WEBHOOK_URL is set`,
        });
      }
    }

    if (data.WEBHOOK_SECRET !== undefined) {
      if (!TELEGRAM_WEBHOOK_SECRET_RE.test(data.WEBHOOK_SECRET)) {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBHOOK_SECRET'],
          message: 'WEBHOOK_SECRET must contain only ASCII letters, digits, underscores, and hyphens ([A-Za-z0-9_-]) per Telegram Bot API',
        });
      } else {
        const weakReason = isPlaceholderOrWeakSecret(data.WEBHOOK_SECRET, MIN_WEBHOOK_SECRET_BYTES);
        if (weakReason) {
          ctx.addIssue({
            code: 'custom',
            path: ['WEBHOOK_SECRET'],
            message: `WEBHOOK_SECRET ${weakReason}`,
          });
        }
      }
    }
  });

export interface AppConfig {
  nodeEnv: string;
  isProduction: boolean;
  isStrictEnv: boolean;
  botToken?: string;
  ownerTelegramId: number;
  ownerIdDefaulted: boolean;
  databasePath: string;
  provider: 'mock' | 'live';
  demoMode: boolean;
  pollIntervalSec: number;
  defaultTz: string;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  port: number;
  webhookUrl?: string;
  webhookSecret?: string;
}

export function loadDotEnv(filePath = path.resolve(process.cwd(), '.env')): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (Object.prototype.hasOwnProperty.call(process.env, key)) continue;
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

export function parseConfig(
  rawEnv: Record<string, string | undefined>,
  options: { requireToken?: boolean } = {},
): AppConfig {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `  - ${i.path.join('.') || 'env'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }

  const data = parsed.data;
  const envLower = data.NODE_ENV.toLowerCase();
  const isProduction = envLower === 'production';
  const isStrictEnv = STRICT_NODE_ENVS.has(envLower);

  if (options.requireToken && !data.BOT_TOKEN) {
    throw new Error(`Invalid environment configuration:\n  - BOT_TOKEN: required when NODE_ENV=${envLower}`);
  }

  const ownerIdDefaulted = data.OWNER_TELEGRAM_ID === undefined;
  // Fail-safe defaults: staging and production default to live provider & demo mode disabled.
  const provider = data.PROVIDER ?? (isStrictEnv ? 'live' : 'mock');
  const demoMode = data.DEMO_MODE ?? !isStrictEnv;

  return {
    nodeEnv: data.NODE_ENV,
    isProduction,
    isStrictEnv,
    botToken: data.BOT_TOKEN,
    ownerTelegramId: data.OWNER_TELEGRAM_ID ?? DEFAULT_SIMULATOR_OWNER_ID,
    ownerIdDefaulted,
    databasePath: data.DATABASE_PATH,
    provider,
    demoMode,
    pollIntervalSec: data.POLL_INTERVAL_SEC,
    defaultTz: data.DEFAULT_TZ,
    logLevel: data.LOG_LEVEL,
    port: data.PORT,
    webhookUrl: data.WEBHOOK_URL,
    webhookSecret: data.WEBHOOK_SECRET,
  };
}

export function loadConfig(options: { requireToken?: boolean; skipDotEnv?: boolean } = {}): AppConfig {
  if (!options.skipDotEnv && !process.env.VITEST && process.env.NODE_ENV !== 'test') {
    loadDotEnv();
  }
  return parseConfig(process.env, { requireToken: options.requireToken });
}
