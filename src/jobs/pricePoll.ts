import { type BotContainer } from '../bot/context.js';
import { getAsset } from '../services/market/assets.js';
import { type Quote } from '../services/market/types.js';

export const KV_LAST_POLL_AT = 'last_poll_at';

export interface PricePollResult {
  symbols: string[];
  quotes: Record<string, Quote>;
  fetched: number;
  stored: number;
  errors: number;
  durationMs: number;
}

export async function runPricePoll(container: BotContainer): Promise<PricePollResult> {
  const startedMs = container.clock.nowMs();
  const watchSymbols = container.repos.watchlist.listAllDistinctSymbols();
  const alertSymbols = container.repos.alerts.listActiveSymbols();
  const symbols = Array.from(new Set([...watchSymbols, ...alertSymbols])).sort();

  if (symbols.length === 0) {
    const nowMs = container.clock.nowMs();
    container.repos.kv.setNumber(KV_LAST_POLL_AT, nowMs);
    return { symbols: [], quotes: {}, fetched: 0, stored: 0, errors: 0, durationMs: 0 };
  }

  const res = await container.provider.getQuotes(symbols, { bypassCache: true });
  const freshSnapshots = Object.values(res.quotes)
    .filter((q) => !q.stale)
    .map((q) => {
      const asset = getAsset(q.symbol);
      return {
        symbol: q.symbol,
        price: q.price,
        quote: asset?.kind === 'fiat' && asset.symbol !== 'USD' ? asset.symbol : 'USD',
        source: q.source,
        ts: q.ts,
      };
    });

  if (freshSnapshots.length > 0) {
    container.repos.prices.insertMany(freshSnapshots);
  }

  const endedMs = container.clock.nowMs();
  const durationMs = Math.max(0, endedMs - startedMs);
  container.repos.kv.setNumber(KV_LAST_POLL_AT, endedMs);

  const fetched = Object.values(res.quotes).filter((q) => !q.stale).length;
  const errorCount = Object.keys(res.errors).length + Object.values(res.quotes).filter((q) => q.stale).length;

  container.events.info(
    'job.pricePoll',
    `Polled ${symbols.length} symbol(s): ${fetched} fresh, ${errorCount} stale/error (${durationMs}ms)`,
    {
      data: {
        symbols: symbols.length,
        fetched,
        stored: freshSnapshots.length,
        errors: errorCount,
        durationMs,
      },
    },
  );

  return {
    symbols,
    quotes: res.quotes,
    fetched,
    stored: freshSnapshots.length,
    errors: errorCount,
    durationMs,
  };
}
