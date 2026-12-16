import {
  escapeHtml,
  formatDateTime,
  formatLocalTimeHm,
  pre,
} from '../bot/format/html.js';
import {
  alignTable,
  buildSparkline,
  formatChangePct,
  formatPrice,
} from '../bot/format/market.js';
import { type Clock } from '../clock.js';
import { type Repos } from '../db/repos/index.js';
import { type UserRow } from '../db/types.js';
import { type EventsService } from './events.js';
import { getAsset } from './market/assets.js';
import { type ResilientMarketProvider } from './market/resilientProvider.js';
import { type OutboxService } from './notifications.js';

export type ReportRange = 'today' | '7d';
export const DIGEST_CATCHUP_WINDOW_MIN = 6 * 60;
const DAY_MS = 24 * 3600_000;

export function parseDigestTime(raw: string): {
  hour: number;
  minute: number;
  normalized: string;
  totalMinutes: number;
} | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(raw.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return {
    hour,
    minute,
    normalized: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    totalMinutes: hour * 60 + minute,
  };
}

export interface BuiltReport {
  html: string;
  symbols: string[];
  hasData: boolean;
}

export interface DigestRunSummary {
  checked: number;
  enqueued: number;
  skippedWindow: number;
}

export class DigestService {
  constructor(
    private readonly repos: Repos,
    private readonly provider: ResilientMarketProvider,
    private readonly outbox: OutboxService,
    private readonly events: EventsService,
    private readonly clock: Clock,
  ) {}

  async buildReport(
    user: UserRow,
    range: ReportRange,
    options: { includeDigestExtras?: boolean; titleOverride?: string } = {},
  ): Promise<BuiltReport> {
    const nowMs = this.clock.nowMs();
    const symbols = this.repos.watchlist.listForUser(user.telegram_id).map((w) => w.symbol);
    const label = range === '7d' ? 'Last 7 Days' : 'Today (24h)';
    const title = options.titleOverride ?? `📊 <b>Watchlist Report — ${label}</b>`;

    if (symbols.length === 0) {
      const extras = options.includeDigestExtras ? this.buildDigestExtrasLines(user, nowMs) : [];
      return {
        html: [
          title,
          '',
          'Your watchlist is empty. Add assets with <code>/watch add BTC ETH EUR</code> to populate reports.',
          ...extras,
        ].join('\n'),
        symbols: [],
        hasData: false,
      };
    }

    const res = await this.provider.getQuotes(symbols);
    const sinceTs = nowMs - (range === '7d' ? 7 * DAY_MS : DAY_MS);

    const rows: string[][] = [];
    let hasDemo = this.provider.name === 'mock';
    let hasStale = false;
    let upCount = 0;
    let downCount = 0;
    let flatCount = 0;
    let topMover: { symbol: string; pct: number } | null = null;

    for (const sym of symbols) {
      const asset = getAsset(sym);
      if (!asset) continue;
      const q = res.quotes[sym];
      const snaps = this.repos.prices.listRange(sym, sinceTs, nowMs);
      const series = snaps.map((s) => s.price);
      if (q) {
        series.push(q.price);
        if (q.isDemo || q.source === 'demo') hasDemo = true;
        if (q.stale) hasStale = true;
      }

      const priceStr = q ? formatPrice(q.price, asset.kind) : 'n/a';
      let changePct = q?.change24hPct ?? null;
      if (changePct === null && series.length >= 2) {
        const first = series[0]!;
        const last = series[series.length - 1]!;
        if (first > 0) changePct = ((last - first) / first) * 100;
      }

      if (changePct !== null) {
        if (changePct > 0.005) upCount++;
        else if (changePct < -0.005) downCount++;
        else flatCount++;

        if (!topMover || Math.abs(changePct) > Math.abs(topMover.pct)) {
          topMover = { symbol: sym, pct: changePct };
        }
      }

      let rangeStr = '—';
      if (series.length > 0) {
        const min = Math.min(...series);
        const max = Math.max(...series);
        rangeStr = `${formatPrice(min, asset.kind)}–${formatPrice(max, asset.kind)}`;
      }

      const spark = buildSparkline(series, 8);
      rows.push([
        sym,
        priceStr,
        formatChangePct(changePct, { emoji: false }),
        rangeStr,
        spark,
      ]);
    }

    const table = alignTable(
      ['Sym', 'Price', '24h', 'Range', 'Trend'],
      rows,
      ['left', 'right', 'right', 'right', 'left'],
    );

    const tags: string[] = [];
    if (hasDemo) tags.push('(demo data)');
    if (hasStale) tags.push('⚠️ stale');

    const summaryParts: string[] = [`${upCount} up`, `${downCount} down`];
    if (flatCount > 0) summaryParts.push(`${flatCount} flat`);
    const topMoverLine = topMover
      ? `Top mover: <b>${escapeHtml(topMover.symbol)}</b> (${formatChangePct(topMover.pct)}).`
      : 'No 24h change data available yet.';

    const lines = [
      `${title}${tags.length > 0 ? ' ' + escapeHtml(tags.join(' · ')) : ''}`,
      '',
      pre(table),
      `<b>Summary:</b> ${escapeHtml(summaryParts.join(', '))} across ${symbols.length} asset${symbols.length === 1 ? '' : 's'}. ${topMoverLine}`,
    ];

    if (options.includeDigestExtras) {
      lines.push(...this.buildDigestExtrasLines(user, nowMs));
    }

    lines.push(
      '',
      `<i>Generated ${escapeHtml(formatDateTime(nowMs, user.tz))} · Crypto in USD, fiat per 1 USD</i>`,
    );

    return {
      html: lines.join('\n'),
      symbols,
      hasData: Object.keys(res.quotes).length > 0,
    };
  }

  private buildDigestExtrasLines(user: UserRow, nowMs: number): string[] {
    const activeAlerts = this.repos.alerts.countActiveForUser(user.telegram_id);
    const triggered24h = this.repos.alerts.listTriggeredSinceForUser(user.telegram_id, nowMs - DAY_MS);
    const lines = ['', `🔔 <b>Active alerts:</b> ${activeAlerts}`];
    if (triggered24h.length > 0) {
      lines.push(`<b>Triggered in last 24h (${triggered24h.length}):</b>`);
      for (const a of triggered24h.slice(0, 5)) {
        const asset = getAsset(a.symbol);
        const val = formatPrice(a.threshold, asset?.kind ?? 'crypto');
        lines.push(`• #${a.id} ${escapeHtml(a.symbol)} ${escapeHtml(a.direction)} ${escapeHtml(val)}`);
      }
    } else {
      lines.push('No alerts triggered in the last 24h.');
    }
    return lines;
  }

  buildReportCsv(symbols: string[], range: ReportRange): Buffer {
    const nowMs = this.clock.nowMs();
    const sinceTs = nowMs - (range === '7d' ? 7 * DAY_MS : DAY_MS);
    const snapshots = this.repos.prices.listRangeForSymbols(symbols, sinceTs);
    const lines = ['timestamp_utc,symbol,price,quote,source'];
    for (const s of snapshots) {
      lines.push(
        `${new Date(s.ts).toISOString()},${s.symbol},${s.price},${s.quote},${s.source}`,
      );
    }
    return Buffer.from(lines.join('\n') + '\n', 'utf8');
  }

  async enqueueDueDigests(): Promise<DigestRunSummary> {
    const nowMs = this.clock.nowMs();
    const users = this.repos.users.listWithDigestEnabled();
    const summary: DigestRunSummary = { checked: users.length, enqueued: 0, skippedWindow: 0 };

    for (const user of users) {
      const parsedTime = parseDigestTime(user.digest_time);
      if (!parsedTime) continue;

      let local: ReturnType<typeof formatLocalTimeHm>;
      try {
        local = formatLocalTimeHm(nowMs, user.tz);
      } catch {
        local = formatLocalTimeHm(nowMs, 'UTC');
      }

      const diffMin = local.minutesSinceMidnight - parsedTime.totalMinutes;
      if (diffMin < 0) continue;

      const dedupeKey = `digest:${user.telegram_id}:${local.date}`;
      if (this.repos.notifications.existsByDedupeKey(dedupeKey)) {
        continue;
      }

      if (diffMin > DIGEST_CATCHUP_WINDOW_MIN) {
        const skipKvKey = `digest_skip:${user.telegram_id}:${local.date}`;
        if (!this.repos.kv.get(skipKvKey)) {
          this.repos.kv.set(skipKvKey, String(nowMs));
          this.events.info(
            'digest.skipped',
            `Skipped daily digest for user ${user.telegram_id} (${local.date}): ${diffMin} min past ${parsedTime.normalized} (> 6h window)`,
            { userId: user.telegram_id, data: { date: local.date, diffMin, tz: user.tz } },
          );
          summary.skippedWindow++;
        }
        continue;
      }

      const built = await this.buildReport(user, 'today', {
        includeDigestExtras: true,
        titleOverride: '☀️ <b>Daily Market Digest</b>',
      });

      const enq = this.outbox.enqueue({
        userId: user.telegram_id,
        kind: 'digest',
        dedupeKey,
        payload: {
          text: built.html,
          summary: `Daily digest for ${local.date}`,
        },
      });
      if (enq.inserted) summary.enqueued++;
    }

    return summary;
  }
}
