import { type Bot, InlineKeyboard } from 'grammy';
import {
  POPULAR_SYMBOLS,
  convertViaUsd,
  formatSupportedAssetsSummary,
  getAsset,
  normalizeSymbol,
  suggestSymbols,
} from '../../services/market/assets.js';
import { parseConvertInput } from '../../services/market/parsers.js';
import { type BotContext } from '../context.js';
import {
  code,
  escapeHtml,
  formatDateTime,
  pre,
  replyHtml,
} from '../format/html.js';
import {
  alignTable,
  formatChangePct,
  formatConvertedAmount,
  formatPrice,
  formatQuoteLabels,
} from '../format/market.js';

export const MAX_WATCHLIST_SIZE = 20;

async function sendTyping(ctx: BotContext): Promise<void> {
  if (!ctx.chat) return;
  try {
    await ctx.api.sendChatAction(ctx.chat.id, 'typing');
  } catch {
    // Non-fatal
  }
}

function formatUnknownSymbolReply(raw: string): string {
  const display = raw.length > 32 ? `${raw.slice(0, 32)}…` : raw;
  const suggestions = raw.length <= 32 ? suggestSymbols(raw) : [];
  const lines = [`❓ Unknown symbol ${code(display)}.`];
  if (suggestions.length > 0) {
    lines.push(`Did you mean: ${suggestions.map(code).join(', ')}?`);
  }
  lines.push('', '<b>Supported assets</b>', escapeHtml(formatSupportedAssetsSummary()));
  return lines.join('\n');
}

export async function renderPricesTable(
  ctx: BotContext,
  title: string,
  symbols: readonly string[],
  options: { emptyText?: string; showRefresh?: boolean } = {},
): Promise<{ html: string; keyboard?: InlineKeyboard }> {
  const tz = ctx.dbUser?.tz ?? ctx.container.config.defaultTz;
  if (symbols.length === 0) {
    return {
      html:
        options.emptyText ??
        '⭐ <b>Your Watchlist</b>\n\nEmpty! Add symbols with <code>/watch add BTC ETH EUR</code>.',
    };
  }

  const res = await ctx.container.provider.getQuotes([...symbols]);
  const rows: string[][] = [];
  let hasDemo = ctx.container.config.provider === 'mock';
  let hasStale = false;
  let latestTs = 0;

  for (const sym of symbols) {
    const asset = getAsset(sym);
    if (!asset) continue;
    const q = res.quotes[sym];
    if (!q) {
      rows.push([sym, 'n/a', '—', 'err']);
      continue;
    }
    if (q.isDemo || q.source === 'demo') hasDemo = true;
    if (q.stale) hasStale = true;
    if (q.ts > latestTs) latestTs = q.ts;

    const unit = asset.kind === 'crypto' ? '$' + formatPrice(q.price, 'crypto') : formatPrice(q.price, 'fiat');
    const unitTag = asset.kind === 'crypto' ? 'USD' : '/USD';
    const chg = formatChangePct(q.change24hPct, { emoji: false });
    const flag = q.stale ? 'stale' : 'ok';
    rows.push([`${sym} (${unitTag})`, unit, chg, flag]);
  }

  const table = alignTable(['Asset', 'Price', '24h', 'State'], rows, ['left', 'right', 'right', 'left']);
  const tags: string[] = [];
  if (hasDemo) tags.push('(demo data)');
  if (hasStale) tags.push('⚠️ includes stale data');

  const lines = [
    `${title}${tags.length > 0 ? ' ' + escapeHtml(tags.join(' · ')) : ''}`,
    '',
    pre(table),
    latestTs > 0
      ? `<i>As of ${escapeHtml(formatDateTime(latestTs, tz))} · Fiat shown as units per 1 USD</i>`
      : '<i>No quotes available right now.</i>',
  ];

  const failedSymbols = Object.keys(res.errors);
  if (failedSymbols.length > 0) {
    const ref = res.errorId ? ` (ref ${code(res.errorId)})` : '';
    lines.push(`⚠️ Unavailable: ${escapeHtml(failedSymbols.join(', '))}${ref}`);
  }

  const keyboard = options.showRefresh ? new InlineKeyboard().text('🔄 Refresh', 'w:refresh') : undefined;
  return { html: lines.join('\n'), keyboard };
}

export async function renderPricesOverview(ctx: BotContext): Promise<{
  html: string;
  keyboard?: InlineKeyboard;
}> {
  return renderPricesTable(ctx, '💹 <b>Market Snapshot</b>', POPULAR_SYMBOLS);
}

export async function renderWatchlist(ctx: BotContext): Promise<{
  html: string;
  keyboard?: InlineKeyboard;
}> {
  const userId = ctx.dbUser!.telegram_id;
  const items = ctx.container.repos.watchlist.listForUser(userId).map((w) => w.symbol);
  return renderPricesTable(ctx, `⭐ <b>Your Watchlist</b> (${items.length}/${MAX_WATCHLIST_SIZE})`, items, {
    showRefresh: items.length > 0,
  });
}

export function registerMarketCommands(bot: Bot<BotContext>): void {
  bot.command('price', async (ctx) => {
    const raw = (ctx.match ?? '').trim().split(/\s+/)[0] ?? '';
    if (!raw) {
      await replyHtml(
        ctx,
        'ℹ️ Usage: <code>/price &lt;SYMBOL&gt;</code>\nExample: <code>/price BTC</code> · <code>/price EUR</code>\n\n<b>Supported assets</b>\n' +
          escapeHtml(formatSupportedAssetsSummary()),
      );
      return;
    }

    const asset = getAsset(raw);
    if (!asset) {
      await replyHtml(ctx, formatUnknownSymbolReply(raw));
      return;
    }

    await sendTyping(ctx);
    const res = await ctx.container.provider.getQuotes([asset.symbol]);
    const quote = res.quotes[asset.symbol];
    if (!quote) {
      const ref = res.errorId ? ` (ref ${code(res.errorId)})` : '';
      await replyHtml(
        ctx,
        `⚠️ Could not fetch a quote for <b>${escapeHtml(asset.symbol)}</b> right now${ref}. Please try again shortly.`,
      );
      return;
    }

    const tz = ctx.dbUser!.tz;
    const labels = formatQuoteLabels(quote);
    const priceDisplay =
      asset.kind === 'crypto'
        ? `$${formatPrice(quote.price, 'crypto')} USD`
        : `${formatPrice(quote.price, 'fiat')} ${asset.symbol} per 1 USD`;

    const lines = [
      `💹 <b>${escapeHtml(asset.name)} (${escapeHtml(asset.symbol)})</b>${labels.length > 0 ? ' ' + escapeHtml(labels.join(' · ')) : ''}`,
      '',
      `• Price: <b>${escapeHtml(priceDisplay)}</b>`,
      `• 24h change: ${formatChangePct(quote.change24hPct)}`,
      `• Source: ${code(quote.source)}${quote.isDemo ? ' (demo data)' : ''}`,
      `• As of: ${escapeHtml(formatDateTime(quote.ts, tz))}`,
    ];
    await replyHtml(ctx, lines.join('\n'));
  });

  bot.command('convert', async (ctx) => {
    const parsed = parseConvertInput(ctx.match ?? '');
    if (!parsed.ok) {
      await replyHtml(ctx, `ℹ️ ${escapeHtml(parsed.message)}`);
      return;
    }

    const { amount, from, to } = parsed.value;
    const fromAsset = getAsset(from)!;
    const toAsset = getAsset(to)!;

    await sendTyping(ctx);
    const symbols = from === to ? [from] : [from, to];
    const res = await ctx.container.provider.getQuotes(symbols);
    const fromQ = res.quotes[from];
    const toQ = res.quotes[to];

    if (!fromQ || !toQ) {
      const missing = [!fromQ ? from : null, !toQ ? to : null].filter(Boolean).join(', ');
      const ref = res.errorId ? ` (ref ${code(res.errorId)})` : '';
      await replyHtml(ctx, `⚠️ Unable to fetch rate for ${escapeHtml(missing)} right now${ref}.`);
      return;
    }

    const converted = convertViaUsd(amount, fromAsset, fromQ.price, toAsset, toQ.price);
    const unitRate = convertViaUsd(1, fromAsset, fromQ.price, toAsset, toQ.price);
    const isDemo = Boolean(fromQ.isDemo || toQ.isDemo || ctx.container.config.provider === 'mock');
    const isStale = Boolean(fromQ.stale || toQ.stale);
    const tags: string[] = [];
    if (isDemo) tags.push('(demo data)');
    if (isStale) tags.push('⚠️ includes stale data');

    const lines = [
      `💱 <b>Currency Conversion</b>${tags.length > 0 ? ' ' + escapeHtml(tags.join(' · ')) : ''}`,
      '',
      `<b>${escapeHtml(formatConvertedAmount(amount, fromAsset))} ${escapeHtml(from)}</b> = <b>${escapeHtml(formatConvertedAmount(converted, toAsset))} ${escapeHtml(to)}</b>`,
      `<i>Rate: 1 ${escapeHtml(from)} = ${escapeHtml(formatConvertedAmount(unitRate, toAsset))} ${escapeHtml(to)}</i>`,
      `<i>As of ${escapeHtml(formatDateTime(Math.min(fromQ.ts, toQ.ts), ctx.dbUser!.tz))}</i>`,
    ];
    await replyHtml(ctx, lines.join('\n'));
  });

  bot.command('watch', async (ctx) => {
    const raw = (ctx.match ?? '').trim();
    const parts = raw.split(/\s+/).filter(Boolean);
    const sub = (parts[0] ?? 'list').toLowerCase();
    const userId = ctx.dbUser!.telegram_id;

    if (sub === 'list') {
      await sendTyping(ctx);
      const { html, keyboard } = await renderWatchlist(ctx);
      await replyHtml(ctx, html, { replyMarkup: keyboard });
      return;
    }

    if (sub === 'add') {
      const inputs = parts.slice(1);
      if (inputs.length === 0) {
        await replyHtml(
          ctx,
          'ℹ️ Usage: <code>/watch add &lt;SYMBOL…&gt;</code>\nExample: <code>/watch add BTC ETH EUR</code>',
        );
        return;
      }

      const added: string[] = [];
      const already: string[] = [];
      const invalid: string[] = [];
      let limitHit = false;
      let currentCount = ctx.container.repos.watchlist.countForUser(userId);
      const nowMs = ctx.container.clock.nowMs();

      for (const token of inputs) {
        const asset = getAsset(token);
        if (!asset) {
          invalid.push(token);
          continue;
        }
        const existing = ctx.container.repos.watchlist
          .listForUser(userId)
          .some((w) => w.symbol === asset.symbol);
        if (existing) {
          already.push(asset.symbol);
          continue;
        }
        if (currentCount >= MAX_WATCHLIST_SIZE) {
          limitHit = true;
          break;
        }
        if (ctx.container.repos.watchlist.add(userId, asset.symbol, nowMs)) {
          added.push(asset.symbol);
          currentCount++;
        }
      }

      const lines: string[] = [];
      if (added.length > 0) lines.push(`✅ Added: ${added.map(code).join(', ')}`);
      if (already.length > 0) lines.push(`ℹ️ Already watching: ${already.map(code).join(', ')}`);
      if (invalid.length > 0) {
        const hint = invalid
          .map((bad) => {
            const s = suggestSymbols(bad, 1)[0];
            return s ? `${code(bad)} (try ${code(s)})` : code(bad);
          })
          .join(', ');
        lines.push(`❓ Unknown: ${hint}`);
      }
      if (limitHit) {
        lines.push(`⚠️ Watchlist limit reached (max ${MAX_WATCHLIST_SIZE} symbols).`);
      }
      lines.push(`<i>Total watching: ${currentCount}/${MAX_WATCHLIST_SIZE}</i>`);
      await replyHtml(ctx, lines.join('\n'));
      return;
    }

    if (sub === 'remove' || sub === 'rm' || sub === 'del') {
      const symRaw = parts[1];
      if (!symRaw) {
        await replyHtml(ctx, 'ℹ️ Usage: <code>/watch remove &lt;SYMBOL&gt;</code>');
        return;
      }
      const sym = normalizeSymbol(symRaw);
      const removed = ctx.container.repos.watchlist.remove(userId, sym);
      if (removed) {
        await replyHtml(ctx, `🗑️ Removed ${code(sym)} from your watchlist.`);
      } else {
        await replyHtml(ctx, `ℹ️ ${code(sym)} is not in your watchlist.`);
      }
      return;
    }

    await replyHtml(
      ctx,
      'ℹ️ Usage:\n• <code>/watch list</code>\n• <code>/watch add BTC ETH EUR</code>\n• <code>/watch remove BTC</code>',
    );
  });
}
