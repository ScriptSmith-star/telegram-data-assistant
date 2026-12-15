import { type AppDatabase } from '../index.js';
import { type AccessRequestRow, type AccessRequestStatus } from '../types.js';

export class AccessRequestsRepo {
  constructor(private readonly db: AppDatabase) {}

  findById(telegramId: number): AccessRequestRow | undefined {
    return this.db
      .prepare('SELECT * FROM access_requests WHERE telegram_id = ?')
      .get(telegramId) as AccessRequestRow | undefined;
  }

  createIfNotExists(input: {
    telegramId: number;
    username: string | null;
    firstName: string | null;
    nowMs: number;
  }): { created: boolean; row: AccessRequestRow } {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO access_requests (
          telegram_id, username, first_name, requested_at, status
        ) VALUES (?, ?, ?, ?, 'pending')`,
      )
      .run(input.telegramId, input.username, input.firstName, input.nowMs);
    return { created: res.changes > 0, row: this.findById(input.telegramId)! };
  }

  reopenIfDenied(input: {
    telegramId: number;
    username: string | null;
    firstName: string | null;
    nowMs: number;
  }): boolean {
    const res = this.db
      .prepare(
        `UPDATE access_requests
         SET status = 'pending', username = ?, first_name = ?, requested_at = ?,
             decided_by = NULL, decided_at = NULL
         WHERE telegram_id = ? AND status = 'denied'`,
      )
      .run(input.username, input.firstName, input.nowMs, input.telegramId);
    return res.changes > 0;
  }

  decideIfPending(
    telegramId: number,
    status: Exclude<AccessRequestStatus, 'pending'>,
    decidedBy: number,
    nowMs: number,
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE access_requests
         SET status = ?, decided_by = ?, decided_at = ?
         WHERE telegram_id = ? AND status = 'pending'`,
      )
      .run(status, decidedBy, nowMs, telegramId);
    return res.changes > 0;
  }

  listPending(limit = 50): AccessRequestRow[] {
    return this.db
      .prepare(
        "SELECT * FROM access_requests WHERE status = 'pending' ORDER BY requested_at ASC LIMIT ?",
      )
      .all(limit) as AccessRequestRow[];
  }
}
