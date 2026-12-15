export interface Quote {
  symbol: string;
  price: number;
  change24hPct: number | null;
  ts: number;
  source: string;
  stale?: boolean;
  staleAgeMs?: number;
  isDemo?: boolean;
}

export interface QuoteResult {
  quotes: Record<string, Quote>;
  errors: Record<string, string>;
  errorId?: string;
}

export interface MarketProvider {
  readonly name: string;
  getQuotes(symbols: string[]): Promise<QuoteResult>;
}

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface ProviderHealth {
  name: string;
  state: CircuitState;
  healthy: boolean;
  consecutiveFailures: number;
  openUntilMs: number | null;
  totalRequestsLast1h: number;
  failedRequestsLast1h: number;
  errorRateLast1h: number;
  cacheHits: number;
  cacheMisses: number;
  cacheHitRate: number;
}

export class ProviderHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = 'ProviderHttpError';
  }
}

export class ProviderTimeoutError extends Error {
  constructor(message = 'Market provider request timed out') {
    super(message);
    this.name = 'ProviderTimeoutError';
  }
}
