import { describe, expect, it } from 'vitest';
import { DEFAULT_SIMULATOR_OWNER_ID, isValidTimeZone, parseConfig } from '../src/config.js';

const STRONG_WEBHOOK_SECRET = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const VALID_BOT_TOKEN = '123456:ABCDEF_valid_token';

describe('config', () => {
  it('loads zero-config defaults for simulator mode in development', () => {
    const cfg = parseConfig({});
    expect(cfg.isProduction).toBe(false);
    expect(cfg.botToken).toBeUndefined();
    expect(cfg.ownerTelegramId).toBe(DEFAULT_SIMULATOR_OWNER_ID);
    expect(cfg.ownerIdDefaulted).toBe(true);
    expect(cfg.databasePath).toBe('./data/bot.db');
    expect(cfg.provider).toBe('mock');
    expect(cfg.demoMode).toBe(true);
    expect(cfg.pollIntervalSec).toBe(60);
    expect(cfg.defaultTz).toBe('UTC');
    expect(cfg.port).toBe(8080);
  });

  it('requires OWNER_TELEGRAM_ID when BOT_TOKEN is set in development', () => {
    expect(() => parseConfig({ BOT_TOKEN: VALID_BOT_TOKEN })).toThrow(/OWNER_TELEGRAM_ID/);
  });

  it('fails closed in production when BOT_TOKEN or OWNER_TELEGRAM_ID is missing or defaulted', () => {
    expect(() => parseConfig({ NODE_ENV: 'production' })).toThrow(/BOT_TOKEN/);
    expect(() => parseConfig({ NODE_ENV: 'production', BOT_TOKEN: VALID_BOT_TOKEN })).toThrow(
      /OWNER_TELEGRAM_ID/,
    );
    expect(() =>
      parseConfig({
        NODE_ENV: 'production',
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: String(DEFAULT_SIMULATOR_OWNER_ID),
      }),
    ).toThrow(/default simulator ID/);
  });

  it('defaults production to live provider and demoMode=false, and rejects mock/demo overrides', () => {
    const prod = parseConfig({
      NODE_ENV: 'production',
      BOT_TOKEN: VALID_BOT_TOKEN,
      OWNER_TELEGRAM_ID: '412890123',
    });
    expect(prod.isProduction).toBe(true);
    expect(prod.provider).toBe('live');
    expect(prod.demoMode).toBe(false);

    expect(() =>
      parseConfig({
        NODE_ENV: 'production',
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: '412890123',
        DEMO_MODE: 'true',
      }),
    ).toThrow(/DEMO_MODE/);

    expect(() =>
      parseConfig({
        NODE_ENV: 'production',
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: '412890123',
        PROVIDER: 'mock',
      }),
    ).toThrow(/PROVIDER/);
  });

  it('rejects placeholder BOT_TOKEN in production', () => {
    expect(() =>
      parseConfig({
        NODE_ENV: 'production',
        BOT_TOKEN: '123456:replace-with-your-token-value',
        OWNER_TELEGRAM_ID: '412890123',
      }),
    ).toThrow(/placeholder/);
  });

  it('enforces HTTPS webhook URL in production and >=32-byte non-placeholder secret', () => {
    // Missing secret
    expect(() =>
      parseConfig({
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: '42',
        WEBHOOK_URL: 'https://bot.acme.org/hook',
      }),
    ).toThrow(/WEBHOOK_SECRET/);

    // Short secret (< 32 bytes)
    expect(() =>
      parseConfig({
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: '42',
        WEBHOOK_URL: 'https://bot.acme.org/hook',
        WEBHOOK_SECRET: 'short-secret-123',
      }),
    ).toThrow(/at least 32 bytes/);

    // Sample/placeholder secret
    expect(() =>
      parseConfig({
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: '42',
        WEBHOOK_URL: 'https://bot.acme.org/hook',
        WEBHOOK_SECRET: 'replace-with-a-long-random-secret-value-123456',
      }),
    ).toThrow(/placeholder/);

    // Low-entropy secret
    expect(() =>
      parseConfig({
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: '42',
        WEBHOOK_URL: 'https://bot.acme.org/hook',
        WEBHOOK_SECRET: 'a'.repeat(40),
      }),
    ).toThrow(/distinct characters/);

    // Disallowed Telegram secret characters
    expect(() =>
      parseConfig({
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: '42',
        WEBHOOK_URL: 'https://bot.acme.org/hook',
        WEBHOOK_SECRET: '9f86d081884c7d659a2feaa0c55ad015$$invalid',
      }),
    ).toThrow(/Telegram Bot API/);

    // HTTP rejected in production
    expect(() =>
      parseConfig({
        NODE_ENV: 'production',
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: '42',
        WEBHOOK_URL: 'http://bot.acme.org/hook',
        WEBHOOK_SECRET: STRONG_WEBHOOK_SECRET,
      }),
    ).toThrow(/https/);

    // HTTP rejected for non-localhost in development
    expect(() =>
      parseConfig({
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: '42',
        WEBHOOK_URL: 'http://remote.acme.org/hook',
        WEBHOOK_SECRET: STRONG_WEBHOOK_SECRET,
      }),
    ).toThrow(/localhost/);

    // example.com rejected in production
    expect(() =>
      parseConfig({
        NODE_ENV: 'production',
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: '42',
        WEBHOOK_URL: 'https://bot.example.com/hook',
        WEBHOOK_SECRET: STRONG_WEBHOOK_SECRET,
      }),
    ).toThrow(/example\.com/);

    // Valid production webhook config
    const ok = parseConfig({
      NODE_ENV: 'production',
      BOT_TOKEN: VALID_BOT_TOKEN,
      OWNER_TELEGRAM_ID: '42',
      WEBHOOK_URL: 'https://bot.acme.org/telegram/webhook',
      WEBHOOK_SECRET: STRONG_WEBHOOK_SECRET,
    });
    expect(ok.webhookUrl).toBe('https://bot.acme.org/telegram/webhook');
    expect(ok.webhookSecret).toBe(STRONG_WEBHOOK_SECRET);

    // HTTP localhost allowed in development
    const devHook = parseConfig({
      BOT_TOKEN: VALID_BOT_TOKEN,
      OWNER_TELEGRAM_ID: '42',
      WEBHOOK_URL: 'http://127.0.0.1:8080/hook',
      WEBHOOK_SECRET: STRONG_WEBHOOK_SECRET,
    });
    expect(devHook.webhookUrl).toBe('http://127.0.0.1:8080/hook');
  });

  it('validates IANA timezones', () => {
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Asia/Tehran')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(() => parseConfig({ DEFAULT_TZ: 'Mars/Olympus' })).toThrow(/DEFAULT_TZ/);
  });

  it('treats NODE_ENV=staging as a strict environment rejecting unsafe defaults', () => {
    expect(() => parseConfig({ NODE_ENV: 'staging' })).toThrow(/BOT_TOKEN/);
    expect(() => parseConfig({ NODE_ENV: 'staging', BOT_TOKEN: VALID_BOT_TOKEN })).toThrow(
      /OWNER_TELEGRAM_ID/,
    );
    expect(() =>
      parseConfig({
        NODE_ENV: 'staging',
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: String(DEFAULT_SIMULATOR_OWNER_ID),
      }),
    ).toThrow(/default simulator ID/);
    expect(() =>
      parseConfig({
        NODE_ENV: 'staging',
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: '412890123',
        PROVIDER: 'mock',
      }),
    ).toThrow(/PROVIDER/);
    expect(() =>
      parseConfig({
        NODE_ENV: 'staging',
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: '412890123',
        DEMO_MODE: 'true',
      }),
    ).toThrow(/DEMO_MODE/);
    expect(() =>
      parseConfig({
        NODE_ENV: 'staging',
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: '412890123',
        WEBHOOK_URL: 'http://staging.acme.org/hook',
        WEBHOOK_SECRET: STRONG_WEBHOOK_SECRET,
      }),
    ).toThrow(/https/);
    expect(() =>
      parseConfig({
        NODE_ENV: 'staging',
        BOT_TOKEN: '000000:OFFLINE_MOCK_TOKEN',
        OWNER_TELEGRAM_ID: '412890123',
      }),
    ).toThrow(/placeholder/);
    expect(() =>
      parseConfig({
        NODE_ENV: 'staging',
        BOT_TOKEN: VALID_BOT_TOKEN,
        OWNER_TELEGRAM_ID: '412890123',
        WEBHOOK_URL: 'https://staging.acme.org/health',
        WEBHOOK_SECRET: STRONG_WEBHOOK_SECRET,
      }),
    ).toThrow(/\/health/);

    // Safe staging config succeeds and defaults to live + demoMode=false
    const safeStaging = parseConfig({
      NODE_ENV: 'staging',
      BOT_TOKEN: VALID_BOT_TOKEN,
      OWNER_TELEGRAM_ID: '412890123',
      WEBHOOK_URL: 'https://staging.acme.org/telegram/webhook',
      WEBHOOK_SECRET: STRONG_WEBHOOK_SECRET,
    });
    expect(safeStaging.isStrictEnv).toBe(true);
    expect(safeStaging.isProduction).toBe(false);
    expect(safeStaging.provider).toBe('live');
    expect(safeStaging.demoMode).toBe(false);
  });

  it('refuses to start runSimulator when NODE_ENV=production or staging', async () => {
    const prev = process.env.NODE_ENV;
    try {
      const { runSimulator } = await import('../src/simulate.js');
      for (const strictEnv of ['production', 'staging']) {
        process.env.NODE_ENV = strictEnv;
        await expect(runSimulator(['--db', ':memory:'])).rejects.toThrow(new RegExp(strictEnv, 'i'));
      }
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prev;
    }
  });
});
