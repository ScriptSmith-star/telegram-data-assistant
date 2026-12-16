import { type AppDatabase } from '../index.js';
import { type NotificationKind, type NotificationRow } from '../types.js';

export const SKIPPED_NOTIFICATIONS_DISABLED = 'skipped:notifications_disabled';
export const CLAIM_TIMEOUT_MS = 2 * 60 * 1000;

export interface EnqueueNotificationInput {
  userId: number;
  kind: NotificationKind;
  dedupeKey: string;
  payload: Record<string, unknown>;
  nowMs: number;
  nextAttemptAt?: number;
}

export class NotificationsRepo {
  constructor(private readonly db: AppDatabase) {}

  enqueue(input: EnqueueNotificationInput): { inserted: boolean; id?: number } {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO notifications (
          user_id, kind, dedupe_key, payload, status, attempts,
          next_attempt_at, created_at
        ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)`,
      )
      .run(
        input.userId,
        input.kind,
        input.dedupeKey,
        JSON.stringify(input.payload),
        input.nextAttemptAt ?? input.nowMs,
        input.nowMs,
      );
    if (res.changes === 0) {
      return { inserted: false };
    }
    return { inserted: true, id: Number(res.lastInsertRowid) };
  }

  findById(id: number): NotificationRow | undefined {
    return this.db
      .prepare('SELECT * FROM notifications WHERE id = ?')
      .get(id) as NotificationRow | undefined;
  }

  findByDedupeKey(dedupeKey: string): NotificationRow | undefined {
    return this.db
      .prepare('SELECT * FROM notifications WHERE dedupe_key = ?')
      .get(dedupeKey) as NotificationRow | undefined;
  }

  existsByDedupeKey(dedupeKey: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS ok FROM notifications WHERE dedupe_key = ? LIMIT 1')
      .get(dedupeKey) as { ok: number } | undefined;
    return row?.ok === 1;
  }

  /**
   * Atomically claims up to `limit` due notifications (including stuck claims older than 2 minutes).
   */
  claimBatch(nowMs: number, claimToken: string, limit = 20): NotificationRow[] {
    const reclaimBefore = nowMs - CLAIM_TIMEOUT_MS;
    const tx = this.db.transaction((): NotificationRow[] => {
      const candidates = this.db
        .prepare(
          `SELECT id FROM notifications
           WHERE status IN ('pending', 'failed')
             AND next_attempt_at <= ?
             AND (claimed_at IS NULL OR claimed_at <= ?)
           ORDER BY next_attempt_at ASC, id ASC
           LIMIT ?`,
        )
        .all(nowMs, reclaimBefore, limit) as Array<{ id: number }>;

      if (candidates.length === 0) return [];

      const updateStmt = this.db.prepare(
        `UPDATE notifications
         SET claimed_at = ?, claim_token = ?
         WHERE id = ?
           AND status IN ('pending', 'failed')
           AND (claimed_at IS NULL OR claimed_at <= ?)`,
      );

      const claimedIds: number[] = [];
      for (const c of candidates) {
        const res = updateStmt.run(nowMs, claimToken, c.id, reclaimBefore);
        if (res.changes > 0) claimedIds.push(c.id);
      }

      if (claimedIds.length === 0) return [];
      const placeholders = claimedIds.map(() => '?').join(', ');
      return this.db
        .prepare(`SELECT * FROM notifications WHERE id IN (${placeholders}) ORDER BY id ASC`)
        .all(...claimedIds) as NotificationRow[];
    });

    return tx();
  }

  markSent(id: number, claimToken: string, nowMs: number, telegramMessageId: number | null): boolean {
    const res = this.db
      .prepare(
        `UPDATE notifications
         SET status = 'sent',
             attempts = attempts + 1,
             sent_at = ?,
             telegram_message_id = ?,
             claimed_at = NULL,
             claim_token = NULL,
             last_error = NULL
         WHERE id = ? AND claim_token = ?`,
      )
      .run(nowMs, telegramMessageId, id, claimToken);
    return res.changes > 0;
  }

  markRetry(id: number, claimToken: string, nextAttemptAt: number, errorMessage: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE notifications
         SET status = 'failed',
             attempts = attempts + 1,
             next_attempt_at = ?,
             last_error = ?,
             claimed_at = NULL,
             claim_token = NULL
         WHERE id = ? AND claim_token = ?`,
      )
      .run(nextAttemptAt, errorMessage, id, claimToken);
    return res.changes > 0;
  }

  markDead(id: number, claimToken: string, errorMessage: string, incrementAttempts = true): boolean {
    const res = this.db
      .prepare(
        `UPDATE notifications
         SET status = 'dead',
             attempts = attempts + ?,
             last_error = ?,
             claimed_at = NULL,
             claim_token = NULL
         WHERE id = ? AND claim_token = ?`,
      )
      .run(incrementAttempts ? 1 : 0, errorMessage, id, claimToken);
    return res.changes > 0;
  }

  listRecentForUser(userId: number, limit = 10): NotificationRow[] {
    return this.db
      .prepare(
        `SELECT * FROM notifications
         WHERE user_id = ? AND (last_error IS NULL OR last_error NOT LIKE 'skipped:%')
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(userId, limit) as NotificationRow[];
  }

  listAll(): NotificationRow[] {
    return this.db.prepare('SELECT * FROM notifications ORDER BY id ASC').all() as NotificationRow[];
  }

  countPending(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM notifications WHERE status IN ('pending', 'failed')")
      .get() as { cnt: number };
    return row.cnt;
  }

  countDead(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM notifications WHERE status = 'dead' AND (last_error IS NULL OR last_error NOT LIKE 'skipped:%')",
      )
      .get() as { cnt: number };
    return row.cnt;
  }

  countSentSince(sinceMs: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM notifications WHERE status = 'sent' AND sent_at >= ?")
      .get(sinceMs) as { cnt: number };
    return row.cnt;
  }

  deleteSentOlderThan(cutoffMs: number): number {
    const res = this.db
      .prepare(
        `DELETE FROM notifications
         WHERE (status = 'sent' AND sent_at IS NOT NULL AND sent_at < ?)
            OR (status = 'dead' AND created_at < ?)`,
      )
      .run(cutoffMs, cutoffMs);
    return res.changes;
  }
}
