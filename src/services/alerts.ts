import { InlineKeyboard } from 'grammy';
import {
  code,
  escapeHtml,
  formatDateTime,
  formatLocalDate,
} from '../bot/format/html.js';
import { formatPrice } from '../bot/format/market.js';
import { type Clock } from '../clock.js';
import { type Repos } from '../db/repos/index.js';
import { type AlertDirection, type AlertRow } from '../db/types.js';
import { type EventsService } from './events.js';
import { getAsset } from './market/assets.js';
import { type ParsedAlert } from './market/parsers.js';
import { type Quote } from './market/types.js';
import { type OutboxService } from './notifications.js';

export const MAX_ACTIVE_ALERTS_PER_USER = 20;
export const REARM_COOLDOWN_MS = 15 * 60_000;
export const REARM_FALSE_CHECKS = 2;
export const SNOOZE_DURATION_MS = 60 * 60_000;
export const MOVE_THRESHOLD_PCT = 5;
const DAY_MS = 24 * 3600_000;
const MOVE_LOOKBACK_WINDOW_MS = 6 * 3600_000;

export function evaluateAlertCondition(
  direction: AlertDirection,
  price: number,
  threshold: number,
): boolean {
  return direction === 'above' ? price >= threshold : price <= threshold;
}

export interface CreateAlertOutcome {
  ok: true;
  alert: AlertRow;
  alreadyTrue: boolean;
}

export interface CreateAlertError {
  ok: false;
  message: string;
}

export interface AlertEvalSummary {
  evaluated: number;
  triggered: number;
  rearmed: number;
}

export interface MoveEvalSummary {
  checked: number;
  enqueued: number;
}

export class AlertsService {
  constructor(
    private readonly repos: Repos,
    private readonly outbox: OutboxService,
    private readonly events: EventsService,
    private readonly clock: Clock,
  ) {}

  createAlert(
    userId: number,
    parsed: ParsedAlert,
    currentPrice?: number,
  ): CreateAlertOutcome | CreateAlertError {
    const activeCount = this.repos.alerts.countActiveForUser(userId);
    if (activeCount >= MAX_ACTIVE_ALERTS_PER_USER) {
      return {
        ok: false,
        message: `You already have ${MAX_ACTIVE_ALERTS_PER_USER} active alerts. Delete one with /alerts before adding another.`,
      };
    }

    const alreadyTrue =
      currentPrice !== undefined &&
      evaluateAlertCondition(parsed.direction, currentPrice, parsed.threshold);

    const alert = this.repos.alerts.create({
      userId,
      symbol: parsed.symbol,
      direction: parsed.direction,
      threshold: parsed.threshold,
      mode: parsed.mode,
      initialState: alreadyTrue ? 'triggered' : 'armed',
      nowMs: this.clock.nowMs(),
    });

    this.events.info('alert.created', `Created alert #${alert.id} (${alert.symbol} ${alert.direction} ${alert.threshold})`, {
      userId,
      data: {
        alertId: alert.id,
        symbol: alert.symbol,
        direction: alert.direction,
        threshold: alert.threshold,
        mode: alert.mode,
        alreadyTrue,
      },
    });

    return { ok: true, alert, alreadyTrue };
  }

  evaluateAll(quotes: Record<string, Quote>): AlertEvalSummary {
    const nowMs = this.clock.nowMs();
    const alerts = this.repos.alerts.listEvaluable();
    const summary: AlertEvalSummary = { evaluated: 0, triggered: 0, rearmed: 0 };

    for (const alert of alerts) {
      const quote = quotes[alert.symbol];
      if (!quote || quote.stale) continue;
      summary.evaluated++;

      const isConditionMet = evaluateAlertCondition(alert.direction, quote.price, alert.threshold);
      const isSnoozed = alert.snoozed_until !== null && alert.snoozed_until > nowMs;

      if (alert.state === 'armed') {
        if (isConditionMet && !isSnoozed) {
          const fired = this.triggerAlertAtomically(alert, quote, nowMs);
          if (fired) {
            summary.triggered++;
          }
        }
        continue;
      }

      if (alert.state === 'triggered') {
        const canRearm =
          alert.mode === 'repeat' || (alert.mode === 'once' && alert.trigger_seq === 0);
        if (!canRearm) continue;

        if (!isConditionMet) {
          const nextFalse = alert.false_checks + 1;
          const cooldownMet =
            alert.last_triggered_at === null ||
            nowMs - alert.last_triggered_at >= REARM_COOLDOWN_MS;

          if (nextFalse >= REARM_FALSE_CHECKS && cooldownMet) {
            if (this.repos.alerts.rearm(alert.id)) {
              summary.rearmed++;
              this.events.debug('alert.rearmed', `Re-armed alert #${alert.id}`, {
                userId: alert.user_id,
                data: { alertId: alert.id, symbol: alert.symbol },
              });
            }
          } else {
            this.repos.alerts.updateFalseChecks(alert.id, nextFalse);
          }
        } else if (alert.false_checks !== 0) {
          this.repos.alerts.updateFalseChecks(alert.id, 0);
        }
      }
    }

    return summary;
  }

  private triggerAlertAtomically(alert: AlertRow, quote: Quote, nowMs: number): boolean {
    const asset = getAsset(alert.symbol);
    const kind = asset?.kind ?? 'crypto';
    const user = this.repos.users.findById(alert.user_id);
    if (!user || user.status !== 'active') return false;

    const dirWord = alert.direction === 'above' ? 'rose above' : 'dropped below';
    const dirArrow = alert.direction === 'above' ? '🟢 ▲' : '🔴 ▼';
    const thresholdStr =
      kind === 'crypto' ? `$${formatPrice(alert.threshold, kind)}` : `${formatPrice(alert.threshold, kind)} ${alert.symbol}/USD`;
    const priceStr =
      kind === 'crypto' ? `$${formatPrice(quote.price, kind)}` : `${formatPrice(quote.price, kind)} ${alert.symbol}/USD`;
    const demoTag = quote.isDemo || quote.source === 'demo' ? ' (demo data)' : '';

    const text = [
      `🚨 <b>Price Alert Triggered</b>${escapeHtml(demoTag)}`,
      '',
      `${dirArrow} <b>${escapeHtml(alert.symbol)}</b> ${dirWord} <b>${escapeHtml(thresholdStr)}</b>`,
      `• Current price: <b>${escapeHtml(priceStr)}</b>`,
      `• Alert ID: ${code('#' + String(alert.id))} (${escapeHtml(alert.mode)})`,
      `• Time: ${escapeHtml(formatDateTime(nowMs, user.tz))}`,
    ].join('\n');

    const keyboard = new InlineKeyboard()
      .text('⏰ Snooze 1h', `a:snooze:${alert.id}`)
      .text('🗑️ Delete alert', `a:del:${alert.id}`);

    const tx = this.repos.db.transaction((): AlertRow | undefined => {
      const updated = this.repos.alerts.markTriggered(alert.id, nowMs);
      if (!updated) return undefined;

      const dedupeKey = `alert:${updated.id}:${updated.trigger_seq}`;
      this.outbox.enqueue({
        userId: updated.user_id,
        kind: 'alert',
        dedupeKey,
        payload: {
          text,
          replyMarkup: keyboard,
          alertId: updated.id,
          alertMode: updated.mode,
          summary: `${updated.symbol} ${dirWord} ${thresholdStr} (now ${priceStr})`,
        },
      });
      return updated;
    });

    const updated = tx();
    if (!updated) return false;

    this.events.info(
      'alert.triggered',
      `Alert #${updated.id} triggered (seq ${updated.trigger_seq}): ${updated.symbol} ${quote.price}`,
      {
        userId: updated.user_id,
        data: {
          alertId: updated.id,
          triggerSeq: updated.trigger_seq,
          symbol: updated.symbol,
          price: quote.price,
          threshold: updated.threshold,
          mode: updated.mode,
        },
      },
    );
    return true;
  }

  evaluateSignificantMoves(quotes: Record<string, Quote>): MoveEvalSummary {
    const nowMs = this.clock.nowMs();
    const summary: MoveEvalSummary = { checked: 0, enqueued: 0 };

    for (const quote of Object.values(quotes)) {
      if (quote.stale || quote.symbol === 'USD') continue;
      summary.checked++;

      const prev = this.repos.prices.getClosestTo(
        quote.symbol,
        nowMs - DAY_MS,
        MOVE_LOOKBACK_WINDOW_MS,
      );
      if (!prev || prev.price <= 0) continue;
      if (nowMs - prev.ts < 12 * 3600_000) continue;

      const pct = ((quote.price - prev.price) / prev.price) * 100;
      if (Math.abs(pct) < MOVE_THRESHOLD_PCT) continue;

      const bucket = Math.trunc(pct / MOVE_THRESHOLD_PCT) * MOVE_THRESHOLD_PCT;
      const asset = getAsset(quote.symbol);
      const kind = asset?.kind ?? 'crypto';
      const priceStr =
        kind === 'crypto' ? `$${formatPrice(quote.price, kind)}` : `${formatPrice(quote.price, kind)} ${quote.symbol}/USD`;
      const prevStr =
        kind === 'crypto' ? `$${formatPrice(prev.price, kind)}` : `${formatPrice(prev.price, kind)} ${quote.symbol}/USD`;
      const sign = pct >= 0 ? '+' : '';
      const indicator = pct >= 0 ? '🟢 ▲' : '🔴 ▼';
      const demoTag = quote.isDemo || quote.source === 'demo' ? ' (demo data)' : '';

      const watchers = this.repos.watchlist.listUsersWatchingSymbol(quote.symbol);
      for (const w of watchers) {
        const localDate = formatLocalDate(nowMs, w.tz);
        const dedupeKey = `move:${w.user_id}:${quote.symbol}:${localDate}:${bucket}`;
        const text = [
          `📈 <b>Significant 24h Move</b>${escapeHtml(demoTag)}`,
          '',
          `${indicator} <b>${escapeHtml(quote.symbol)}</b> moved <b>${sign}${pct.toFixed(2)}%</b> vs 24h ago`,
          `• Now: <b>${escapeHtml(priceStr)}</b> (was ${escapeHtml(prevStr)})`,
          `• Time: ${escapeHtml(formatDateTime(nowMs, w.tz))}`,
        ].join('\n');

        const res = this.outbox.enqueue({
          userId: w.user_id,
          kind: 'move',
          dedupeKey,
          payload: {
            text,
            summary: `${quote.symbol} ${sign}${pct.toFixed(2)}% in 24h (${priceStr})`,
          },
        });
        if (res.inserted) summary.enqueued++;
      }
    }

    return summary;
  }

  snoozeAlert(alertId: number, userId: number): { ok: boolean; untilMs?: number } {
    const untilMs = this.clock.nowMs() + SNOOZE_DURATION_MS;
    const ok = this.repos.alerts.snooze(alertId, userId, untilMs);
    if (ok) {
      this.events.info('alert.snoozed', `Snoozed alert #${alertId} for 1h`, {
        userId,
        data: { alertId, untilMs },
      });
    }
    return ok ? { ok: true, untilMs } : { ok: false };
  }

  deleteAlert(alertId: number, userId: number): boolean {
    const ok = this.repos.alerts.deleteForUser(alertId, userId);
    if (ok) {
      this.events.info('alert.deleted', `Deleted alert #${alertId}`, {
        userId,
        data: { alertId },
      });
    }
    return ok;
  }
}
