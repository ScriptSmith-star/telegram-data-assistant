import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBot } from '../src/bot/createBot.js';
import { MockTelegramTransport } from '../src/bot/transport.js';
import { parseConfig } from '../src/config.js';
import { convertViaUsd, getAsset, suggestSymbols } from '../src/services/market/assets.js';
import { LiveMarketProvider, type FetchLike } from '../src/services/market/liveProvider.js';
import { MockMarketProvider } from '../src/services/market/mockProvider.js';
import { parseAlertInput, parseConvertInput, parsePositiveNumber } from '../src/services/market/parsers.js';
import { ResilientMarketProvider } from '../src/services/market/resilientProvider.js';
import { type MarketProvider, ProviderHttpError, type QuoteResult } from '../src/services/market/types.js';
import { createTempDb, type TempDbContext } from './helpers.js';

describe('parsers, assets, and conversion math', () => {
  it('parses flexible numbers and enforces bounds', () => {
    expect(parsePositiveNumber('100')).toBe(100);
    expect(parsePositiveNumber('0.5')).toBe(0.5);
    expect(parsePositiveNumber('1,000.50')).toBe(1000.5);
    expect(parsePositiveNumber('1 000')).toBe(1000);
    expect(parsePositiveNumber('1.234,56')).toBe(1234.56);
    expect(parsePositiveNumber('$50,000')).toBe(50000);
    expect(parsePositiveNumber('1000000000000')).toBe(1e12);
    expect(parsePositiveNumber('1000000000001')).toBeNull();
    expect(parsePositiveNumber('0')).toBeNull();
    expect(parsePositiveNumber('-5')).toBeNull();
    expect(parsePositiveNumber('NaN')).toBeNull();
    expect(parsePositiveNumber('abc')).toBeNull();
  });

  it('parses flexible /convert inputs and rejects bad ones', () => {
    expect(parseConvertInput('100 usd eur')).toEqual({
      ok: true,
      value: { amount: 100, from: 'USD', to: 'EUR' },
    });
    expect(parseConvertInput('100 USD to EUR')).toEqual({
      ok: true,
      value: { amount: 100, from: 'USD', to: 'EUR' },
    });
    expect(parseConvertInput('1,000.50 usd eur')).toEqual({
      ok: true,
      value: { amount: 1000.5, from: 'USD', to: 'EUR' },
    });
    expect(parseConvertInput('1 000 usd eur')).toEqual({
      ok: true,
      value: { amount: 1000, from: 'USD', to: 'EUR' },
    });
    expect(parseConvertInput('0.5 BTC -> EUR')).toEqual({
      ok: true,
      value: { amount: 0.5, from: 'BTC', to: 'EUR' },
    });

    const badSym = parseConvertInput('10 BTCC EUR');
    expect(badSym.ok).toBe(false);
    if (!badSym.ok) {
      expect(badSym.suggestions).toContain('BTC');
    }

    expect(parseConvertInput('-10 USD EUR').ok).toBe(false);
    expect(parseConvertInput('0 USD EUR').ok).toBe(false);
    expect(parseConvertInput('9999999999999 USD EUR').ok).toBe(false);
    expect(parseConvertInput('').ok).toBe(false);
  });

  it('parses /alert inputs', () => {
    expect(parseAlertInput('BTC > 70000')).toEqual({
      ok: true,
      value: { symbol: 'BTC', direction: 'above', threshold: 70000, mode: 'once' },
    });
    expect(parseAlertInput('BTC>70,000')).toEqual({
      ok: true,
      value: { symbol: 'BTC', direction: 'above', threshold: 70000, mode: 'once' },
    });
    expect(parseAlertInput('eur below 0.9 repeat')).toEqual({
      ok: true,
      value: { symbol: 'EUR', direction: 'below', threshold: 0.9, mode: 'repeat' },
    });
    expect(parseAlertInput('ETH above 3 500 once')).toEqual({
      ok: true,
      value: { symbol: 'ETH', direction: 'above', threshold: 3500, mode: 'once' },
    });
    expect(parseAlertInput('BTC > -10').ok).toBe(false);
    expect(parseAlertInput('BTC > NaN').ok).toBe(false);
    expect(parseAlertInput('BTC == 10').ok).toBe(false);
  });

  it('suggests closest symbols using Levenshtein distance', () => {
    expect(suggestSymbols('BCT')).toContain('BTC');
    expect(suggestSymbols('ETG')).toContain('ETH');
    expect(suggestSymbols('EURO')).toContain('EUR');
    expect(suggestSymbols('ZZZZZZZZ')).toEqual([]);
  });

  it('converts accurately across crypto and fiat via USD cross rate', () => {
    const btc = getAsset('BTC')!;
    const usd = getAsset('USD')!;
    const eur = getAsset('EUR')!;
    const irr = getAsset('IRR')!;

    expect(convertViaUsd(100, usd, 1, eur, 0.92)).toBeCloseTo(92, 6);
    expect(convertViaUsd(92, eur, 0.92, usd, 1)).toBeCloseTo(100, 6);
    expect(convertViaUsd(0.5, btc, 65000, eur, 0.92)).toBeCloseTo(29900, 6);
    expect(convertViaUsd(100, usd, 1, irr, 600000)).toBeCloseTo(60_000_000, 2);
  });
});

describe('market providers and resilient wrapper', () => {
  const contexts: TempDbContext[] = [];
  const noSleep = async () => {};

  function makeCtx(iso?: string): TempDbContext {
    const c = createTempDb(iso);
    contexts.push(c);
    return c;
  }

  afterEach(() => {
    while (contexts.length > 0) contexts.pop()?.cleanup();
  });

  it('MockMarketProvider is deterministic per 5-minute bucket and supports overrides', async () => {
    const { clock } = makeCtx('2026-01-15T12:00:00.000Z');
    const mock = new MockMarketProvider(clock);
    const a = await mock.getQuotes(['BTC', 'EUR']);
    const b = await mock.getQuotes(['btc', 'eur']);
    expect(a.quotes.BTC?.price).toBe(b.quotes.BTC?.price);
    expect(a.quotes.BTC?.isDemo).toBe(true);
    expect(a.quotes.BTC?.source).toBe('demo');

    mock.setOverride('BTC', 77777);
    const c = await mock.getQuotes(['BTC']);
    expect(c.quotes.BTC?.price).toBe(77777);

    mock.resetOverrides();
    const d = await mock.getQuotes(['BTC']);
    expect(d.quotes.BTC?.price).toBe(a.quotes.BTC?.price);
  });

  it('LiveMarketProvider fetches CoinGecko + open.er-api and computes fiat 24h change from snapshots', async () => {
    const { clock, repos } = makeCtx('2026-01-15T12:00:00.000Z');
    repos.prices.insert({
      symbol: 'EUR',
      price: 0.9,
      quote: 'USD',
      source: 'open.er-api',
      ts: clock.nowMs() - 24 * 3600_000,
    });

    const fetchFn: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('coingecko')) {
        return new Response(
          JSON.stringify({ bitcoin: { usd: 66000, usd_24h_change: 2.5 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('open.er-api')) {
        return new Response(
          JSON.stringify({ result: 'success', rates: { EUR: 0.945, GBP: 0.8 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const live = new LiveMarketProvider(clock, repos.prices, { fetchFn });
    const res = await live.getQuotes(['BTC', 'EUR', 'GBP', 'USD']);
    expect(res.quotes.BTC?.price).toBe(66000);
    expect(res.quotes.BTC?.change24hPct).toBe(2.5);
    expect(res.quotes.EUR?.price).toBe(0.945);
    expect(res.quotes.EUR?.change24hPct).toBe(5);
    expect(res.quotes.GBP?.change24hPct).toBeNull();
    expect(res.quotes.USD?.price).toBe(1);
  });

  it('retries with backoff and honors Retry-After on 429', async () => {
    const { clock, repos, events } = makeCtx();
    const sleeps: number[] = [];
    let calls = 0;

    const inner: MarketProvider = {
      name: 'flaky',
      async getQuotes() {
        calls++;
        if (calls === 1) throw new ProviderHttpError('rate limited', 429, 4);
        if (calls === 2) throw new ProviderHttpError('server error', 503);
        return {
          quotes: {
            BTC: { symbol: 'BTC', price: 64000, change24hPct: 1, ts: clock.nowMs(), source: 'flaky' },
          },
          errors: {},
        };
      },
    };

    const provider = new ResilientMarketProvider(inner, repos.prices, events, clock, {
      baseDelayMs: 200,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0,
    });

    const res = await provider.getQuotes(['BTC']);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([4000, 400]);
    expect(res.quotes.BTC?.price).toBe(64000);
  });

  it('completes retries using the default sleep timer without leaving promises hanging', async () => {
    const { clock, repos, events } = makeCtx();
    let calls = 0;
    const provider = new ResilientMarketProvider(
      {
        name: 'flaky-real-timer',
        async getQuotes() {
          calls++;
          if (calls < 2) throw new ProviderHttpError('temp', 503);
          return {
            quotes: {
              BTC: { symbol: 'BTC', price: 64100, change24hPct: 0, ts: clock.nowMs(), source: 'flaky' },
            },
            errors: {},
          };
        },
      },
      repos.prices,
      events,
      clock,
      { baseDelayMs: 5, maxRetries: 1, random: () => 0 },
    );
    const res = await provider.getQuotes(['BTC']);
    expect(calls).toBe(2);
    expect(res.quotes.BTC?.price).toBe(64100);
  });

  it('coalesces concurrent identical requests and serves cache within TTL', async () => {
    const { clock, repos, events } = makeCtx();
    let resolveInner!: (val: QuoteResult) => void;
    let calls = 0;

    const inner: MarketProvider = {
      name: 'slow',
      async getQuotes() {
        calls++;
        return new Promise<QuoteResult>((resolve) => {
          resolveInner = resolve;
        });
      },
    };

    const provider = new ResilientMarketProvider(inner, repos.prices, events, clock, {
      cacheTtlMs: 30_000,
      sleep: noSleep,
    });

    const p1 = provider.getQuotes(['BTC', 'ETH']);
    const p2 = provider.getQuotes(['ETH', 'BTC']);
    expect(calls).toBe(1);

    resolveInner({
      quotes: {
        BTC: { symbol: 'BTC', price: 65000, change24hPct: 0, ts: clock.nowMs(), source: 'slow' },
        ETH: { symbol: 'ETH', price: 3200, change24hPct: 0, ts: clock.nowMs(), source: 'slow' },
      },
      errors: {},
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.quotes.BTC?.price).toBe(65000);
    expect(r2.quotes.ETH?.price).toBe(3200);

    // Cached within 30s
    await provider.getQuotes(['BTC']);
    expect(calls).toBe(1);
    expect(provider.getHealth().cacheHits).toBeGreaterThanOrEqual(1);

    // Expires after 30s
    clock.advanceMs(30_001);
    const p3 = provider.getQuotes(['BTC']);
    expect(calls).toBe(2);
    resolveInner({
      quotes: { BTC: { symbol: 'BTC', price: 66000, change24hPct: 1, ts: clock.nowMs(), source: 'slow' } },
      errors: {},
    });
    expect((await p3).quotes.BTC?.price).toBe(66000);
  });

  it('opens circuit after 5 consecutive failures, returns stale snapshot, and recovers after 60s', async () => {
    const { clock, repos, events } = makeCtx('2026-01-15T12:00:00.000Z');
    repos.prices.insert({
      symbol: 'BTC',
      price: 61000,
      quote: 'USD',
      source: 'coingecko',
      ts: clock.nowMs() - 12 * 60_000,
    });

    let shouldFail = true;
    const getQuotes = vi.fn(async (): Promise<QuoteResult> => {
      if (shouldFail) throw new ProviderHttpError('down', 503);
      return {
        quotes: {
          BTC: { symbol: 'BTC', price: 68000, change24hPct: 3, ts: clock.nowMs(), source: 'coingecko' },
        },
        errors: {},
      };
    });

    const provider = new ResilientMarketProvider(
      { name: 'live', getQuotes },
      repos.prices,
      events,
      clock,
      { maxRetries: 0, circuitFailureThreshold: 5, circuitOpenMs: 60_000, sleep: noSleep },
    );

    for (let i = 0; i < 5; i++) {
      const r = await provider.getQuotes(['BTC']);
      expect(r.quotes.BTC?.stale).toBe(true);
      expect(r.quotes.BTC?.staleAgeMs).toBe(12 * 60_000);
    }
    expect(provider.getHealth().state).toBe('open');
    expect(getQuotes).toHaveBeenCalledTimes(5);

    // While open, inner provider is NOT called
    const whileOpen = await provider.getQuotes(['BTC']);
    expect(whileOpen.quotes.BTC?.stale).toBe(true);
    expect(getQuotes).toHaveBeenCalledTimes(5);

    // Advance 60s -> half_open -> probe succeeds -> closed
    clock.advanceMs(60_000);
    expect(provider.getHealth().state).toBe('half_open');
    shouldFail = false;
    const recovered = await provider.getQuotes(['BTC']);
    expect(recovered.quotes.BTC?.price).toBe(68000);
    expect(recovered.quotes.BTC?.stale).toBeUndefined();
    expect(provider.getHealth().state).toBe('closed');
  });

  it('times out hanging providers', async () => {
    const { clock, repos, events } = makeCtx();
    const inner: MarketProvider = {
      name: 'hang',
      getQuotes: () => new Promise(() => {}),
    };
    const provider = new ResilientMarketProvider(inner, repos.prices, events, clock, {
      timeoutMs: 30,
      maxRetries: 0,
      sleep: noSleep,
    });
    const res = await provider.getQuotes(['BTC']);
    expect(res.quotes.BTC).toBeUndefined();
    expect(res.errors.BTC).toBeDefined();
    expect(res.errorId).toMatch(/^ERR-/);
  });

  it('runs /price, /convert, and /watch end-to-end with demo labels', async () => {
    const dbCtx = makeCtx();
    const transport = new MockTelegramTransport();
    const config = parseConfig({ OWNER_TELEGRAM_ID: '10', LOG_LEVEL: 'silent' });
    const { bot, container } = createBot({
      db: dbCtx.db,
      config,
      clock: dbCtx.clock,
      transport,
    });

    container.mockProvider?.setOverride('BTC', 65000);
    container.mockProvider?.setOverride('EUR', 0.92);

    await bot.handleUpdate(transport.makeTextUpdate({ userId: 10, text: '/price BTC' }));
    expect(transport.lastMessageFor(10)?.text).toContain('65,000.00');
    expect(transport.lastMessageFor(10)?.text).toContain('(demo data)');

    await bot.handleUpdate(transport.makeTextUpdate({ userId: 10, text: '/price BTCC' }));
    expect(transport.lastMessageFor(10)?.text).toContain('BTC');

    await bot.handleUpdate(transport.makeTextUpdate({ userId: 10, text: '/convert 0.5 BTC EUR' }));
    expect(transport.lastMessageFor(10)?.text).toContain('29,900.00 EUR');

    await bot.handleUpdate(transport.makeTextUpdate({ userId: 10, text: '/watch add BTC ETH EUR' }));
    await bot.handleUpdate(transport.makeTextUpdate({ userId: 10, text: '/watch list' }));
    expect(transport.lastMessageFor(10)?.text).toContain('BTC');
    expect(transport.lastMessageFor(10)?.replyMarkup?.inline_keyboard[0]?.[0]?.text).toContain('Refresh');

    await bot.handleUpdate(transport.makeCallbackUpdate({ userId: 10, data: 'w:refresh' }));
    expect(transport.lastMessageFor(10)?.edited).toBe(true);

    await bot.handleUpdate(transport.makeTextUpdate({ userId: 10, text: '/watch remove ETH' }));
    expect(dbCtx.repos.watchlist.listForUser(10).map((w) => w.symbol)).toEqual(['BTC', 'EUR']);
  });

  it('truncates overly long unknown symbols in /price responses', async () => {
    const dbCtx = makeCtx();
    const transport = new MockTelegramTransport();
    const config = parseConfig({ OWNER_TELEGRAM_ID: '10', LOG_LEVEL: 'silent' });
    const { bot } = createBot({
      db: dbCtx.db,
      config,
      clock: dbCtx.clock,
      transport,
    });

    const huge = 'X'.repeat(180);
    await bot.handleUpdate(transport.makeTextUpdate({ userId: 10, text: `/price ${huge}` }));
    const reply = transport.lastMessageFor(10)?.text ?? '';
    expect(reply).toContain(`${'X'.repeat(32)}…`);
    expect(reply).not.toContain('X'.repeat(60));
  });
});
