import { type Clock } from '../../clock.js';
import { type PricesRepo } from '../../db/repos/prices.js';
import { type EventsService } from '../events.js';
import { normalizeSymbol } from './assets.js';
import {
  type CircuitState,
  type MarketProvider,
  type ProviderHealth,
  ProviderHttpError,
  ProviderTimeoutError,
  type Quote,
  type QuoteResult,
} from './types.js';

interface CacheEntry {
  quote: Quote;
  expiresAtMs: number;
}

export interface ResilientProviderOptions {
  timeoutMs?: number;
  maxRetries?: number;
  baseDelayMs?: number;
  cacheTtlMs?: number;
  circuitFailureThreshold?: number;
  circuitOpenMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const HOUR_MS = 3600_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isRetryable(err: unknown): boolean {
  if (err instanceof ProviderTimeoutError) return true;
  if (err instanceof ProviderHttpError) {
    return err.status === 429 || err.status >= 500 || err.status === 408;
  }
  if (err instanceof Error && err.name === 'ZodError') return false;
  // Network/fetch errors
  return true;
}

export class ResilientMarketProvider implements MarketProvider {
  public readonly name: string;

  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly cacheTtlMs: number;
  private readonly circuitFailureThreshold: number;
  private readonly circuitOpenMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;

  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<QuoteResult>>();

  private circuitState: CircuitState = 'closed';
  private consecutiveFailures = 0;
  private openUntilMs: number | null = null;

  private cacheHits = 0;
  private cacheMisses = 0;
  private readonly requestLog: Array<{ ts: number; ok: boolean }> = [];

  constructor(
    public readonly inner: MarketProvider,
    private readonly pricesRepo: PricesRepo,
    private readonly events: EventsService,
    private readonly clock: Clock,
    options: ResilientProviderOptions = {},
  ) {
    this.name = inner.name;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.baseDelayMs = options.baseDelayMs ?? 300;
    this.cacheTtlMs = options.cacheTtlMs ?? 30_000;
    this.circuitFailureThreshold = options.circuitFailureThreshold ?? 5;
    this.circuitOpenMs = options.circuitOpenMs ?? 60_000;
    this.sleepFn = options.sleep ?? defaultSleep;
    this.randomFn = options.random ?? Math.random;
  }

  invalidateCache(): void {
    this.cache.clear();
  }

  resetCircuit(): void {
    this.circuitState = 'closed';
    this.consecutiveFailures = 0;
    this.openUntilMs = null;
  }

  private pruneRequestLog(nowMs: number): void {
    const cutoff = nowMs - HOUR_MS;
    while (this.requestLog.length > 0 && (this.requestLog[0]?.ts ?? 0) < cutoff) {
      this.requestLog.shift();
    }
  }

  private recordRequest(ok: boolean): void {
    const nowMs = this.clock.nowMs();
    this.requestLog.push({ ts: nowMs, ok });
    this.pruneRequestLog(nowMs);
  }

  private currentCircuitState(nowMs: number): CircuitState {
    if (this.circuitState === 'open' && this.openUntilMs !== null && nowMs >= this.openUntilMs) {
      this.circuitState = 'half_open';
    }
    return this.circuitState;
  }

  getHealth(): ProviderHealth {
    const nowMs = this.clock.nowMs();
    this.pruneRequestLog(nowMs);
    const state = this.currentCircuitState(nowMs);
    const total1h = this.requestLog.length;
    const failed1h = this.requestLog.filter((r) => !r.ok).length;
    const cacheTotal = this.cacheHits + this.cacheMisses;
    return {
      name: this.name,
      state,
      healthy: state === 'closed',
      consecutiveFailures: this.consecutiveFailures,
      openUntilMs: state === 'open' ? this.openUntilMs : null,
      totalRequestsLast1h: total1h,
      failedRequestsLast1h: failed1h,
      errorRateLast1h: total1h > 0 ? failed1h / total1h : 0,
      cacheHits: this.cacheHits,
      cacheMisses: this.cacheMisses,
      cacheHitRate: cacheTotal > 0 ? this.cacheHits / cacheTotal : 0,
    };
  }

  async getQuotes(rawSymbols: string[], options: { bypassCache?: boolean } = {}): Promise<QuoteResult> {
    const symbols = Array.from(new Set(rawSymbols.map(normalizeSymbol).filter(Boolean))).sort();
    if (symbols.length === 0) return { quotes: {}, errors: {} };

    const nowMs = this.clock.nowMs();
    const quotes: Record<string, Quote> = {};
    const missing: string[] = [];

    for (const sym of symbols) {
      if (!options.bypassCache) {
        const cached = this.cache.get(sym);
        if (cached && cached.expiresAtMs > nowMs) {
          this.cacheHits++;
          quotes[sym] = cached.quote;
          continue;
        }
      }
      this.cacheMisses++;
      missing.push(sym);
    }

    if (missing.length === 0) {
      return { quotes, errors: {} };
    }

    const key = missing.join(',');
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = this.fetchWithResilience(missing).finally(() => {
        this.inflight.delete(key);
      });
      this.inflight.set(key, pending);
    }

    const fetched = await pending;
    return {
      quotes: { ...quotes, ...fetched.quotes },
      errors: fetched.errors,
      errorId: fetched.errorId,
    };
  }

  private async callWithTimeout(symbols: string[]): Promise<QuoteResult> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.inner.getQuotes(symbols),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new ProviderTimeoutError(`Provider ${this.name} timed out after ${this.timeoutMs}ms`));
          }, this.timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private buildStaleFallback(symbols: string[], reason: string, errorId?: string): QuoteResult {
    const nowMs = this.clock.nowMs();
    const quotes: Record<string, Quote> = {};
    const errors: Record<string, string> = {};

    for (const sym of symbols) {
      const snap = this.pricesRepo.getLatest(sym);
      if (snap) {
        quotes[sym] = {
          symbol: sym,
          price: snap.price,
          change24hPct: null,
          ts: snap.ts,
          source: snap.source,
          stale: true,
          staleAgeMs: Math.max(0, nowMs - snap.ts),
          isDemo: snap.source === 'demo' || this.name === 'mock',
        };
      } else {
        errors[sym] = reason;
      }
    }

    return { quotes, errors, errorId };
  }

  private async fetchWithResilience(symbols: string[]): Promise<QuoteResult> {
    const nowMs = this.clock.nowMs();
    const state = this.currentCircuitState(nowMs);

    if (state === 'open') {
      const remainingSec = Math.max(1, Math.ceil(((this.openUntilMs ?? nowMs) - nowMs) / 1000));
      const reason = `Market provider temporarily unavailable (circuit open, retry in ${remainingSec}s)`;
      const { errorId } = this.events.error('provider.error', reason, {
        data: { provider: this.name, state: 'open', symbols, remainingSec },
      });
      this.recordRequest(false);
      return this.buildStaleFallback(symbols, reason, errorId);
    }

    let lastErr: unknown;
    const totalAttempts = this.maxRetries + 1;

    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      try {
        const res = await this.callWithTimeout(symbols);
        const fetchedAt = this.clock.nowMs();

        // Reset circuit breaker on success
        this.consecutiveFailures = 0;
        this.circuitState = 'closed';
        this.openUntilMs = null;
        this.recordRequest(true);

        // Cache fresh quotes
        for (const [sym, q] of Object.entries(res.quotes)) {
          this.cache.set(sym, { quote: q, expiresAtMs: fetchedAt + this.cacheTtlMs });
        }

        // Fill any partial symbol failures from stale snapshots
        const finalQuotes: Record<string, Quote> = { ...res.quotes };
        const finalErrors: Record<string, string> = {};
        let partialErrorId: string | undefined;

        for (const [sym, errMsg] of Object.entries(res.errors)) {
          if (!partialErrorId) {
            const logged = this.events.error('provider.error', `Partial quote failure for ${sym}: ${errMsg}`, {
              data: { provider: this.name, symbol: sym, error: errMsg },
            });
            partialErrorId = logged.errorId;
          }
          const snap = this.pricesRepo.getLatest(sym);
          if (snap) {
            finalQuotes[sym] = {
              symbol: sym,
              price: snap.price,
              change24hPct: null,
              ts: snap.ts,
              source: snap.source,
              stale: true,
              staleAgeMs: Math.max(0, fetchedAt - snap.ts),
              isDemo: snap.source === 'demo' || this.name === 'mock',
            };
          } else {
            finalErrors[sym] = errMsg;
          }
        }

        return { quotes: finalQuotes, errors: finalErrors, errorId: partialErrorId };
      } catch (err) {
        lastErr = err;
        const canRetry = attempt < this.maxRetries && isRetryable(err);
        if (!canRetry) break;

        let delayMs: number;
        if (err instanceof ProviderHttpError && err.status === 429 && err.retryAfterSec) {
          delayMs = Math.min(30_000, Math.max(50, err.retryAfterSec * 1000));
        } else {
          const exp = this.baseDelayMs * Math.pow(2, attempt);
          const jitter = exp * 0.25 * this.randomFn();
          delayMs = Math.round(exp + jitter);
        }
        await this.sleepFn(delayMs);
      }
    }

    // All retries failed
    this.consecutiveFailures++;
    this.recordRequest(false);
    const failNow = this.clock.nowMs();
    if (this.consecutiveFailures >= this.circuitFailureThreshold || state === 'half_open') {
      this.circuitState = 'open';
      this.openUntilMs = failNow + this.circuitOpenMs;
    }

    const message = lastErr instanceof Error ? lastErr.message : String(lastErr);
    const { errorId } = this.events.error('provider.error', `Provider ${this.name} failed: ${message}`, {
      data: {
        provider: this.name,
        symbols,
        consecutiveFailures: this.consecutiveFailures,
        circuitState: this.circuitState,
        status: lastErr instanceof ProviderHttpError ? lastErr.status : undefined,
        error: message,
      },
    });

    return this.buildStaleFallback(symbols, 'Market provider unavailable', errorId);
  }
}
