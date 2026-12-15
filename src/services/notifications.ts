import crypto from 'node:crypto';
import { type Api, GrammyError } from 'grammy';
import { type InlineKeyboardMarkup } from 'grammy/types';
import { splitMessage } from '../bot/format/html.js';
import { type Clock } from '../clock.js';
import { type Repos } from '../db/repos/index.js';
import { SKIPPED_NOTIFICATIONS_DISABLED } from '../db/repos/notifications.js';
import { type NotificationKind, type NotificationRow } from '../db/types.js';
import { type EventsService } from './events.js';

export const OUTBOX_BACKOFF_MS = [
  5_000,
  15_000,
  60_000,
  5 * 60_000,
  15 * 60_000,
] as const;

export const OUTBOX_MAX_ATTEMPTS = 6;
export const SKIPPED_USER_INACTIVE = 'skipped:user_inactive';

export interface OutboxPayload {
  text: string;
  parseMode?: 'HTML';
  replyMarkup?: InlineKeyboardMarkup;
  summary?: string;
  alertId?: number;
  alertMode?: 'once' | 'repeat';
}

export interface EnqueueParams {
  userId: number;
  kind: NotificationKind;
  dedupeKey: string;
  payload: OutboxPayload;
  nextAttemptAt?: number;
}

export interface ProcessBatchResult {
  claimed: number;
  sent: number;
  retried: number;
  dead: number;
  skipped: number;
}

function isUnreachableError(err: GrammyError): boolean {
  if (err.error_code === 403) return true;
  if (
    err.error_code === 400 &&
    /chat not found|user is deactivated|bot was blocked|bot can't initiate/i.test(err.description)
  ) {
    return true;
  }
  return false;
}

export class OutboxService {
  constructor(
    private readonly repos: Repos,
    private readonly events: EventsService,
    private readonly clock: Clock,
  ) {}

  enqueue(params: EnqueueParams): { inserted: boolean; id?: number } {
    const res = this.repos.notifications.enqueue({
      userId: params.userId,
      kind: params.kind,
      dedupeKey: params.dedupeKey,
      payload: params.payload as unknown as Record<string, unknown>,
      nowMs: this.clock.nowMs(),
      nextAttemptAt: params.nextAttemptAt,
    });

    if (!res.inserted) {
      this.events.debug('outbox.deduped', `Skipped duplicate notification ${params.dedupeKey}`, {
        userId: params.userId,
        data: { kind: params.kind, dedupeKey: params.dedupeKey },
      });
    }
    return res;
  }

  async processBatch(api: Api, limit = 20): Promise<ProcessBatchResult> {
    const claimToken = crypto.randomBytes(8).toString('hex');
    const claimed = this.repos.notifications.claimBatch(this.clock.nowMs(), claimToken, limit);
    const result: ProcessBatchResult = {
      claimed: claimed.length,
      sent: 0,
      retried: 0,
      dead: 0,
      skipped: 0,
    };

    for (const row of claimed) {
      await this.deliverOne(api, row, claimToken, result);
    }
    return result;
  }

  private finalizeOnceAlert(row: NotificationRow, payload: OutboxPayload): void {
    if (row.kind === 'alert' && payload.alertMode === 'once' && payload.alertId !== undefined) {
      this.repos.alerts.disableIfOnceTriggered(payload.alertId);
    }
  }

  private async deliverOne(
    api: Api,
    row: NotificationRow,
    claimToken: string,
    result: ProcessBatchResult,
  ): Promise<void> {
    let payload: OutboxPayload;
    try {
      payload = JSON.parse(row.payload) as OutboxPayload;
    } catch {
      this.repos.notifications.markDead(row.id, claimToken, 'Invalid JSON payload');
      result.dead++;
      this.events.error('outbox.dead', `Notification #${row.id} has corrupt JSON payload`, {
        userId: row.user_id,
        data: { notificationId: row.id, dedupeKey: row.dedupe_key },
      });
      return;
    }

    const user = this.repos.users.findById(row.user_id);
    if (!user || (user.status !== 'active' && row.kind !== 'admin' && row.kind !== 'system')) {
      this.repos.notifications.markDead(row.id, claimToken, SKIPPED_USER_INACTIVE, false);
      this.finalizeOnceAlert(row, payload);
      result.skipped++;
      return;
    }

    const ignoresToggle = row.kind === 'admin' || row.kind === 'system';
    if (!ignoresToggle && user.notifications_enabled === 0) {
      this.repos.notifications.markDead(
        row.id,
        claimToken,
        SKIPPED_NOTIFICATIONS_DISABLED,
        false,
      );
      this.finalizeOnceAlert(row, payload);
      result.skipped++;
      return;
    }

    try {
      const chunks = splitMessage(payload.text);
      let lastMessageId: number | null = null;
      for (let i = 0; i < chunks.length; i++) {
        const isLast = i === chunks.length - 1;
        const sent = await api.sendMessage(row.user_id, chunks[i]!, {
          parse_mode: payload.parseMode ?? 'HTML',
          reply_markup: isLast ? payload.replyMarkup : undefined,
          link_preview_options: { is_disabled: true },
        });
        lastMessageId = sent.message_id;
      }

      // Immediately mark sent in the same tick to minimize the restart-after-send window.
      this.repos.notifications.markSent(row.id, claimToken, this.clock.nowMs(), lastMessageId);
      this.finalizeOnceAlert(row, payload);
      result.sent++;
      this.events.debug('outbox.sent', `Delivered ${row.kind} notification #${row.id}`, {
        userId: row.user_id,
        data: { notificationId: row.id, kind: row.kind, telegramMessageId: lastMessageId },
      });
    } catch (err) {
      this.handleDeliveryError(row, payload, claimToken, err, result);
    }
  }

  private handleDeliveryError(
    row: NotificationRow,
    payload: OutboxPayload,
    claimToken: string,
    err: unknown,
    result: ProcessBatchResult,
  ): void {
    const nowMs = this.clock.nowMs();
    const errMsg = err instanceof Error ? err.message : String(err);

    if (err instanceof GrammyError) {
      if (isUnreachableError(err)) {
        const tx = this.repos.db.transaction(() => {
          this.repos.notifications.markDead(row.id, claimToken, `${err.error_code}: ${err.description}`);
          this.repos.users.updateNotificationsEnabled(row.user_id, false);
          this.finalizeOnceAlert(row, payload);
        });
        tx();
        result.dead++;
        this.events.warn('user.unreachable', `Disabled notifications for user ${row.user_id} (${err.error_code})`, {
          userId: row.user_id,
          data: { notificationId: row.id, errorCode: err.error_code, description: err.description },
        });
        return;
      }

      if (err.error_code === 429) {
        const nextAttempt = row.attempts + 1;
        if (nextAttempt >= OUTBOX_MAX_ATTEMPTS) {
          this.markExhausted(row, payload, claimToken, errMsg, result);
          return;
        }
        const retryAfterSec = err.parameters?.retry_after ?? 30;
        const delayMs = Math.max(1_000, retryAfterSec * 1_000);
        this.repos.notifications.markRetry(row.id, claimToken, nowMs + delayMs, errMsg);
        result.retried++;
        this.events.warn('outbox.rate_limited', `429 sending notification #${row.id}; retry in ${retryAfterSec}s`, {
          userId: row.user_id,
          data: { notificationId: row.id, retryAfterSec, attempt: nextAttempt },
        });
        return;
      }

      if (err.error_code >= 400 && err.error_code < 500) {
        this.repos.notifications.markDead(row.id, claimToken, `${err.error_code}: ${err.description}`);
        this.finalizeOnceAlert(row, payload);
        result.dead++;
        this.events.error('outbox.dead', `Permanent ${err.error_code} error on notification #${row.id}`, {
          userId: row.user_id,
          data: { notificationId: row.id, errorCode: err.error_code, description: err.description },
        });
        return;
      }
    }

    // 5xx or network/transient error -> exponential backoff
    const nextAttempt = row.attempts + 1;
    if (nextAttempt >= OUTBOX_MAX_ATTEMPTS) {
      this.markExhausted(row, payload, claimToken, errMsg, result);
      return;
    }

    const delayMs = OUTBOX_BACKOFF_MS[Math.min(row.attempts, OUTBOX_BACKOFF_MS.length - 1)] ?? 900_000;
    this.repos.notifications.markRetry(row.id, claimToken, nowMs + delayMs, errMsg);
    result.retried++;
    this.events.warn('outbox.retry', `Retry #${nextAttempt} for notification #${row.id} in ${delayMs / 1000}s`, {
      userId: row.user_id,
      data: { notificationId: row.id, attempt: nextAttempt, delayMs, error: errMsg },
    });
  }

  private markExhausted(
    row: NotificationRow,
    payload: OutboxPayload,
    claimToken: string,
    errMsg: string,
    result: ProcessBatchResult,
  ): void {
    this.repos.notifications.markDead(row.id, claimToken, errMsg);
    this.finalizeOnceAlert(row, payload);
    result.dead++;
    this.events.error('outbox.dead', `Notification #${row.id} moved to dead after ${OUTBOX_MAX_ATTEMPTS} attempts`, {
      userId: row.user_id,
      data: { notificationId: row.id, kind: row.kind, dedupeKey: row.dedupe_key, error: errMsg },
    });
  }
}
