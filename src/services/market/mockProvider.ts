import crypto from 'node:crypto';
import { type Clock } from '../../clock.js';
import { getAsset, normalizeSymbol } from './assets.js';
import { type MarketProvider, ProviderHttpError, type Quote, type QuoteResult } from './types.js';

const BUCKET_MS = 5 * 60_000;
const BUCKETS_PER_DAY = 288;

export type MockFailMode = 'off' | 'on' | 'once';

function seededUnit(seed: string): number {
  const hash = crypto.createHash('sha256').update(seed).digest();
  const num = hash.readUInt32BE(0);
  return num / 0xffffffff; // [0, 1]
}

function deterministicWalkPrice(symbol: string, basePrice: number, bucket: number, isCrypto: boolean): number {
  if (symbol === 'USD') return 1;
  // Combine a slow macro wave + 5-minute deterministic walk offsets anchored to day start.
  const volatility = isCrypto ? 0.035 : 0.008;
  const macro = Math.sin(bucket / 48 + seededUnit(`phase:${symbol}`) * Math.PI * 2) * volatility * 0.6;
  const stepNoise = (seededUnit(`${symbol}:${bucket}`) - 0.5) * 2 * volatility;
  const micro = (seededUnit(`m:${symbol}:${Math.floor(bucket / 6)}`) - 0.5) * volatility * 0.8;
  const factor = Math.max(0.25, 1 + macro + stepNoise * 0.4 + micro);
  return Number((basePrice * factor).toPrecision(8));
}

export class MockMarketProvider implements MarketProvider {
  public readonly name = 'mock';
  private readonly overrides = new Map<string, number>();
  private failMode: MockFailMode = 'off';

  constructor(private readonly clock: Clock) {}

  setOverride(symbol: string, price: number): void {
    this.overrides.set(normalizeSymbol(symbol), price);
  }

  clearOverride(symbol: string): boolean {
    return this.overrides.delete(normalizeSymbol(symbol));
  }

  resetOverrides(): void {
    this.overrides.clear();
  }

  getOverrides(): Record<string, number> {
    return Object.fromEntries(this.overrides.entries());
  }

  setFailMode(mode: MockFailMode): void {
    this.failMode = mode;
  }

  getFailMode(): MockFailMode {
    return this.failMode;
  }

  async getQuotes(rawSymbols: string[]): Promise<QuoteResult> {
    if (this.failMode === 'on') {
      throw new ProviderHttpError('Simulated market provider outage', 503);
    }
    if (this.failMode === 'once') {
      this.failMode = 'off';
      throw new ProviderHttpError('Simulated transient market provider outage', 503);
    }

    const nowMs = this.clock.nowMs();
    const bucket = Math.floor(nowMs / BUCKET_MS);
    const quotes: Record<string, Quote> = {};
    const errors: Record<string, string> = {};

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
          source: 'demo',
          isDemo: true,
        };
        continue;
      }

      const prevPrice = deterministicWalkPrice(
        sym,
        asset.basePrice,
        bucket - BUCKETS_PER_DAY,
        asset.kind === 'crypto',
      );
      const override = this.overrides.get(sym);
      const price =
        override !== undefined
          ? override
          : deterministicWalkPrice(sym, asset.basePrice, bucket, asset.kind === 'crypto');
      const change24hPct = prevPrice > 0 ? ((price - prevPrice) / prevPrice) * 100 : 0;

      quotes[sym] = {
        symbol: sym,
        price,
        change24hPct: Number(change24hPct.toFixed(2)),
        ts: nowMs,
        source: 'demo',
        isDemo: true,
      };
    }

    return { quotes, errors };
  }
}
