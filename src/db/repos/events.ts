import { type AppDatabase } from '../index.js';
import { type EventLevel, type EventRow } from '../types.js';

export interface InsertEventInput {
  ts: number;
  level: EventLevel;
  type: string;
  userId?: number | null;
  chatId?: number | null;
  command?: string | null;
  message: string;
  data?: Record<string, unknown> | null;
  errorId?: string | null;
}

export class EventsRepo {
  constructor(private readonly db: AppDatabase) {}

  insert(input: InsertEventInput): number {
    const res = this.db
      .prepare(
        `INSERT INTO events (ts, level, type, user_id, chat_id, command, message, data, error_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.ts,
        input.level,
        input.type,
        input.userId ?? null,
        input.chatId ?? null,
        input.command ?? null,
        input.message,
        input.data ? JSON.stringify(input.data) : null,
        input.errorId ?? null,
      );
    return Number(res.lastInsertRowid);
  }

  query(filters: {
    limit?: number;
    level?: EventLevel;
    type?: string;
    userId?: number;
  }): EventRow[] {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters.level) {
      conditions.push('level = ?');
      params.push(filters.level);
    }
    if (filters.type) {
      conditions.push('type = ?');
      params.push(filters.type);
    }
    if (filters.userId !== undefined) {
      conditions.push('user_id = ?');
      params.push(filters.userId);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, filters.limit ?? 20));
    params.push(limit);

    return this.db
      .prepare(`SELECT * FROM events ${where} ORDER BY ts DESC, id DESC LIMIT ?`)
      .all(...params) as EventRow[];
  }

  recentErrors(limit = 10): EventRow[] {
    return this.db
      .prepare("SELECT * FROM events WHERE level = 'error' ORDER BY ts DESC, id DESC LIMIT ?")
      .all(Math.max(1, Math.min(100, limit))) as EventRow[];
  }

  findByErrorId(errorId: string): EventRow | undefined {
    return this.db
      .prepare('SELECT * FROM events WHERE error_id = ? ORDER BY id DESC LIMIT 1')
      .get(errorId) as EventRow | undefined;
  }

  countByTypeSince(type: string, sinceMs: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM events WHERE type = ? AND ts >= ?')
      .get(type, sinceMs) as { cnt: number };
    return row.cnt;
  }

  deleteOlderThan(cutoffMs: number): number {
    const res = this.db.prepare('DELETE FROM events WHERE ts < ?').run(cutoffMs);
    return res.changes;
  }
}
