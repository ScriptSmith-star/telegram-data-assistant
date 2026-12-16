export type AssetKind = 'crypto' | 'fiat';

export interface AssetInfo {
  symbol: string;
  name: string;
  kind: AssetKind;
  coingeckoId?: string;
  basePrice: number; // USD per 1 unit for crypto; units per 1 USD for fiat
}

export const ASSETS_LIST: readonly AssetInfo[] = [
  // Crypto (quoted in USD per 1 coin)
  { symbol: 'BTC', name: 'Bitcoin', kind: 'crypto', coingeckoId: 'bitcoin', basePrice: 65_000 },
  { symbol: 'ETH', name: 'Ethereum', kind: 'crypto', coingeckoId: 'ethereum', basePrice: 3_200 },
  { symbol: 'SOL', name: 'Solana', kind: 'crypto', coingeckoId: 'solana', basePrice: 145 },
  { symbol: 'TON', name: 'Toncoin', kind: 'crypto', coingeckoId: 'the-open-network', basePrice: 5.4 },
  { symbol: 'BNB', name: 'BNB', kind: 'crypto', coingeckoId: 'binancecoin', basePrice: 590 },
  { symbol: 'XRP', name: 'XRP', kind: 'crypto', coingeckoId: 'ripple', basePrice: 0.62 },
  { symbol: 'DOGE', name: 'Dogecoin', kind: 'crypto', coingeckoId: 'dogecoin', basePrice: 0.145 },
  { symbol: 'ADA', name: 'Cardano', kind: 'crypto', coingeckoId: 'cardano', basePrice: 0.48 },

  // Fiat (shown as units per 1 USD)
  { symbol: 'USD', name: 'US Dollar', kind: 'fiat', basePrice: 1 },
  { symbol: 'EUR', name: 'Euro', kind: 'fiat', basePrice: 0.92 },
  { symbol: 'GBP', name: 'British Pound', kind: 'fiat', basePrice: 0.79 },
  { symbol: 'JPY', name: 'Japanese Yen', kind: 'fiat', basePrice: 152 },
  { symbol: 'CHF', name: 'Swiss Franc', kind: 'fiat', basePrice: 0.88 },
  { symbol: 'CAD', name: 'Canadian Dollar', kind: 'fiat', basePrice: 1.36 },
  { symbol: 'AUD', name: 'Australian Dollar', kind: 'fiat', basePrice: 1.52 },
  { symbol: 'TRY', name: 'Turkish Lira', kind: 'fiat', basePrice: 34.5 },
  { symbol: 'AED', name: 'UAE Dirham', kind: 'fiat', basePrice: 3.6725 },
  { symbol: 'IRR', name: 'Iranian Rial', kind: 'fiat', basePrice: 600_000 },
] as const;

export const ASSETS_MAP = new Map<string, AssetInfo>(ASSETS_LIST.map((a) => [a.symbol, a]));

export const CRYPTO_SYMBOLS = ASSETS_LIST.filter((a) => a.kind === 'crypto').map((a) => a.symbol);
export const FIAT_SYMBOLS = ASSETS_LIST.filter((a) => a.kind === 'fiat' && a.symbol !== 'USD').map(
  (a) => a.symbol,
);
export const ALL_SYMBOLS = ASSETS_LIST.map((a) => a.symbol);
export const POPULAR_SYMBOLS = ['BTC', 'ETH', 'SOL', 'EUR', 'GBP', 'JPY'] as const;

export function normalizeSymbol(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function getAsset(symbol: string): AssetInfo | undefined {
  return ASSETS_MAP.get(normalizeSymbol(symbol));
}

export function isSupportedSymbol(symbol: string): boolean {
  return ASSETS_MAP.has(normalizeSymbol(symbol));
}

export function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        (prev[j] ?? 0) + 1,
        (curr[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + cost,
      );
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n] ?? 0;
}

export function suggestSymbols(raw: string, limit = 3): string[] {
  const target = normalizeSymbol(raw);
  if (!target) return [];
  const scored = ALL_SYMBOLS.map((sym) => ({
    sym,
    dist: levenshtein(target, sym),
  })).sort((a, b) => a.dist - b.dist || a.sym.localeCompare(b.sym));

  const maxDist = Math.max(2, Math.ceil(target.length * 0.6));
  return scored
    .filter((s) => s.dist <= maxDist)
    .slice(0, limit)
    .map((s) => s.sym);
}

/**
 * Returns USD value of 1 unit of the asset.
 * - Crypto is stored as USD per 1 coin -> price.
 * - Fiat is stored as units per 1 USD -> 1 / price.
 * - USD -> 1.
 */
export function usdPerUnit(asset: AssetInfo, price: number): number {
  if (asset.symbol === 'USD') return 1;
  if (asset.kind === 'crypto') return price;
  return 1 / price;
}

export function convertViaUsd(
  amount: number,
  from: AssetInfo,
  fromPrice: number,
  to: AssetInfo,
  toPrice: number,
): number {
  if (from.symbol === to.symbol) return amount;
  return (amount * usdPerUnit(from, fromPrice)) / usdPerUnit(to, toPrice);
}

export function formatSupportedAssetsSummary(): string {
  return `Crypto: ${CRYPTO_SYMBOLS.join(', ')}\nFiat (per 1 USD): USD, ${FIAT_SYMBOLS.join(', ')}`;
}
