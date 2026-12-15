import { type AppDatabase } from '../index.js';
import {
  type AlertDirection,
  type AlertMode,
  type AlertRow,
  type AlertState,
} from '../types.js';

export interface CreateAlertInput {
  userId: number;
  symbol: string;
  direction: AlertDirection;
  threshold: number;
  mode: AlertMode;
  initialState: AlertState;
  nowMs: number;
}

export class AlertsRepo {
  constructor(private readonly db: AppDatabase) {}

  create(input: CreateAlertInput): AlertRow {
    const res = this.db
      .prepare(
        `INSERT INTO alerts (
          user_id, symbol, direction, threshold, mode, state,
          trigger_seq, last_triggered_at, false_checks, snoozed_until, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, 0, NULL, ?)`,
      )
      .run(
        input.userId,
        input.symbol,
        input.direction,
        input.threshold,
        input.mode,
        input.initialState,
        input.nowMs,
      );
    return this.findById(Number(res.lastInsertRowid))!;
  }

  findById(id: number): AlertRow | undefined {
    return this.db.prepare('SELECT * FROM alerts WHERE id = ?').get(id) as AlertRow | undefined;
  }

  listForUser(userId: number): AlertRow[] {
    return this.db
      .prepare('SELECT * FROM alerts WHERE user_id = ? ORDER BY created_at DESC, id DESC')
      .all(userId) as AlertRow[];
  }

  countActiveForUser(userId: number): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM alerts WHERE user_id = ? AND state IN ('armed', 'triggered')",
      )
      .get(userId) as { cnt: number };
    return row.cnt;
  }

  countActiveTotal(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM alerts a
         INNER JOIN users u ON u.telegram_id = a.user_id
         WHERE u.status = 'active' AND a.state IN ('armed', 'triggered')`,
      )
      .get() as { cnt: number };
    return row.cnt;
  }

  listTriggeredSinceForUser(userId: number, sinceMs: number): AlertRow[] {
    return this.db
      .prepare(
        `SELECT * FROM alerts
         WHERE user_id = ? AND last_triggered_at IS NOT NULL AND last_triggered_at >= ?
         ORDER BY last_triggered_at DESC`,
      )
      .all(userId, sinceMs) as AlertRow[];
  }

  listActiveSymbols(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT a.symbol
         FROM alerts a
         INNER JOIN users u ON u.telegram_id = a.user_id
         WHERE u.status = 'active' AND a.state IN ('armed', 'triggered')
         ORDER BY a.symbol ASC`,
      )
      .all() as Array<{ symbol: string }>;
    return rows.map((r) => r.symbol);
  }

  listEvaluable(): AlertRow[] {
    return this.db
      .prepare(
        `SELECT a.*
         FROM alerts a
         INNER JOIN users u ON u.telegram_id = a.user_id
         WHERE u.status = 'active' AND a.state IN ('armed', 'triggered')
         ORDER BY a.id ASC`,
      )
      .all() as AlertRow[];
  }

  markTriggered(id: number, nowMs: number): AlertRow | undefined {
    const res = this.db
      .prepare(
        `UPDATE alerts
         SET state = 'triggered',
             trigger_seq = trigger_seq + 1,
             last_triggered_at = ?,
             false_checks = 0
         WHERE id = ? AND state = 'armed'`,
      )
      .run(nowMs, id);
    if (res.changes === 0) return undefined;
    return this.findById(id);
  }

  updateFalseChecks(id: number, falseChecks: number): void {
    this.db.prepare('UPDATE alerts SET false_checks = ? WHERE id = ?').run(falseChecks, id);
  }

  rearm(id: number): boolean {
    const res = this.db
      .prepare("UPDATE alerts SET state = 'armed', false_checks = 0 WHERE id = ? AND state = 'triggered'")
      .run(id);
    return res.changes > 0;
  }

  disable(id: number): boolean {
    const res = this.db
      .prepare("UPDATE alerts SET state = 'disabled' WHERE id = ? AND state != 'disabled'")
      .run(id);
    return res.changes > 0;
  }

  disableIfOnceTriggered(id: number): boolean {
    const res = this.db
      .prepare(
        "UPDATE alerts SET state = 'disabled' WHERE id = ? AND mode = 'once' AND state = 'triggered'",
      )
      .run(id);
    return res.changes > 0;
  }

  snooze(id: number, userId: number, untilMs: number): boolean {
    const res = this.db
      .prepare(
        "UPDATE alerts SET snoozed_until = ? WHERE id = ? AND user_id = ? AND state != 'disabled'",
      )
      .run(untilMs, id, userId);
    return res.changes > 0;
  }

  deleteForUser(id: number, userId: number): boolean {
    const res = this.db
      .prepare('DELETE FROM alerts WHERE id = ? AND user_id = ?')
      .run(id, userId);
    return res.changes > 0;
  }
}
