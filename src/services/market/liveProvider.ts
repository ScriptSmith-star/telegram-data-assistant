import { z } from 'zod';
import { type Clock } from '../../clock.js';
import { type PricesRepo } from '../../db/repos/prices.js';
import { getAsset, normalizeSymbol } from './assets.js';
import {
  type MarketProvider,
  ProviderHttpError,
  ProviderTimeoutError,
  type Quote,
  type QuoteResult,
} from './types.js';

const COINGECKO_URL = 'https://api.coingecko.com/api/v3/simple/price';
const ER_API_URL = 'https://open.er-api.com/v6/latest/USD';
const DAY_MS = 24 * 3600_000;
const DAY_WINDOW_MS = 6 * 3600_000;

const coingeckoSchema = z.record(
  z.string(),
  z.object({
    usd: z.number().finite().positive(),
    usd_24h_change: z.number().finite().nullable().optional(),
  }),
);

const erApiSchema = z.object({
  result: z.string(),
  rates: z.record(z.string(), z.number().finite().positive()),
});

export type FetchLike = typeof fetch;

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return Math.max(1, Math.ceil((parsed - Date.now()) / 1000));
  }
  return undefined;
}

export class LiveMarketProvider implements MarketProvider {
  public readonly name = 'live';
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;

  constructor(
    private readonly clock: Clock,
    private readonly pricesRepo?: PricesRepo,
    options: { fetchFn?: FetchLike; timeoutMs?: number } = {},
  ) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 8_000;
  }

  private async fetchJson(url: string, label: string): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        headers: { accept: 'application/json', 'user-agent': 'telegram-data-assistant/1.0' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new ProviderTimeoutError(`${label} request timed out after ${this.timeoutMs}ms`);
      }
      throw err;
    }

    if (!res.ok) {
      const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
      throw new ProviderHttpError(`${label} returned HTTP ${res.status}`, res.status, retryAfter);
    }

    return res.json();
  }

  async getQuotes(rawSymbols: string[]): Promise<QuoteResult> {
    const nowMs = this.clock.nowMs();
    const quotes: Record<string, Quote> = {};
    const errors: Record<string, string> = {};

    const cryptoIds = new Map<string, string>(); // coingeckoId -> symbol
    const fiatSymbols: string[] = [];

    for (const raw of rawSymbols) {
      const sym = normalizeSymbol(raw);
      const asset = getAsset(sym);
      if (!asset) {
        errors[sym] = `Unsupported symbol: ${raw}`;
        continue;
      }
      if (sym === 'USD') {
        quotes.USD = {
          symbol: 'USD',
          price: 1,
          change24hPct: 0,
          ts: nowMs,
          source: 'base',
          isDemo: false,
        };
      } else if (asset.kind === 'crypto' && asset.coingeckoId) {
        cryptoIds.set(asset.coingeckoId, sym);
      } else {
        fiatSymbols.push(sym);
      }
    }

    let cryptoErr: unknown;
    let fiatErr: unknown;

    const tasks: Array<Promise<void>> = [];

    if (cryptoIds.size > 0) {
      tasks.push(
        (async () => {
          try {
            const idsParam = Array.from(cryptoIds.keys()).join(',');
            const url = `${COINGECKO_URL}?ids=${encodeURIComponent(idsParam)}&vs_currencies=usd&include_24hr_change=true`;
            const body = await this.fetchJson(url, 'CoinGecko');
            const parsed = coingeckoSchema.parse(body);
            for (const [id, sym] of cryptoIds.entries()) {
              const entry = parsed[id];
              if (!entry) {
                errors[sym] = `CoinGecko omitted ${sym}`;
                continue;
              }
              quotes[sym] = {
                symbol: sym,
                price: entry.usd,
                change24hPct:
                  entry.usd_24h_change !== undefined && entry.usd_24h_change !== null
                    ? Number(entry.usd_24h_change.toFixed(2))
                    : null,
                ts: nowMs,
                source: 'coingecko',
                isDemo: false,
              };
            }
          } catch (err) {
            cryptoErr = err;
            for (const sym of cryptoIds.values()) {
              errors[sym] = err instanceof Error ? err.message : String(err);
            }
          }
        })(),
      );
    }

    if (fiatSymbols.length > 0) {
      tasks.push(
        (async () => {
          try {
            const body = await this.fetchJson(ER_API_URL, 'open.er-api.com');
            const parsed = erApiSchema.parse(body);
            if (parsed.result !== 'success') {
              throw new ProviderHttpError(`open.er-api.com returned result=${parsed.result}`, 502);
            }
            for (const sym of fiatSymbols) {
              const rate = parsed.rates[sym];
              if (rate === undefined) {
                errors[sym] = `open.er-api.com omitted ${sym}`;
                continue;
              }
              let change24hPct: number | null = null;
              if (this.pricesRepo) {
                const prev = this.pricesRepo.getClosestTo(sym, nowMs - DAY_MS, DAY_WINDOW_MS);
                if (prev && prev.price > 0) {
                  change24hPct = Number((((rate - prev.price) / prev.price) * 100).toFixed(2));
                }
              }
              quotes[sym] = {
                symbol: sym,
                price: rate,
                change24hPct,
                ts: nowMs,
                source: 'open.er-api',
                isDemo: false,
              };
            }
          } catch (err) {
            fiatErr = err;
            for (const sym of fiatSymbols) {
              errors[sym] = err instanceof Error ? err.message : String(err);
            }
          }
        })(),
      );
    }

    await Promise.all(tasks);

    // If every upstream call threw (no live quotes obtained at all), rethrow so retry/circuit breaker triggers.
    const requestedUpstream = cryptoIds.size + fiatSymbols.length;
    const gotUpstream = Object.keys(quotes).filter((s) => s !== 'USD').length;
    if (requestedUpstream > 0 && gotUpstream === 0) {
      const rootErr = cryptoErr ?? fiatErr;
      if (rootErr instanceof Error) throw rootErr;
      throw new Error(typeof rootErr === 'string' ? rootErr : 'All live market data providers failed');
    }

    return { quotes, errors };
  }
}
