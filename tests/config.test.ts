import { describe, expect, it } from 'vitest';
import { DEFAULT_SIMULATOR_OWNER_ID, isValidTimeZone, parseConfig } from '../src/config.js';

describe('config', () => {
  it('loads zero-config defaults for simulator mode', () => {
    const cfg = parseConfig({});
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

  it('requires OWNER_TELEGRAM_ID when BOT_TOKEN is set', () => {
    expect(() => parseConfig({ BOT_TOKEN: '123456:ABCDEF_valid_token' })).toThrow(
      /OWNER_TELEGRAM_ID/,
    );
  });

  it('accepts valid BOT_TOKEN + OWNER_TELEGRAM_ID', () => {
    const cfg = parseConfig({
      BOT_TOKEN: '123456:ABCDEF_valid_token',
      OWNER_TELEGRAM_ID: '42',
      PROVIDER: 'live',
      DEMO_MODE: 'false',
      DEFAULT_TZ: 'Europe/Amsterdam',
    });
    expect(cfg.ownerTelegramId).toBe(42);
    expect(cfg.ownerIdDefaulted).toBe(false);
    expect(cfg.provider).toBe('live');
    expect(cfg.demoMode).toBe(false);
    expect(cfg.defaultTz).toBe('Europe/Amsterdam');
  });

  it('requires WEBHOOK_SECRET when WEBHOOK_URL is provided', () => {
    expect(() =>
      parseConfig({
        BOT_TOKEN: '123456:ABCDEF_valid_token',
        OWNER_TELEGRAM_ID: '42',
        WEBHOOK_URL: 'https://bot.example.com/hook',
      }),
    ).toThrow(/WEBHOOK_SECRET/);
  });

  it('validates IANA timezones', () => {
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('Asia/Tehran')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
    expect(() => parseConfig({ DEFAULT_TZ: 'Mars/Olympus' })).toThrow(/DEFAULT_TZ/);
  });
});
