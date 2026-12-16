import { type AppDatabase } from '../index.js';
import { type ImportRow } from '../types.js';

export class ImportsRepo {
  constructor(private readonly db: AppDatabase) {}

  create(input: {
    userId: number;
    filename: string;
    rows: number;
    columns: number;
    summary: Record<string, unknown>;
    nowMs: number;
  }): ImportRow {
    const res = this.db
      .prepare(
        `INSERT INTO imports (user_id, filename, rows, columns, summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.userId,
        input.filename,
        input.rows,
        input.columns,
        JSON.stringify(input.summary),
        input.nowMs,
      );
    return this.findById(Number(res.lastInsertRowid))!;
  }

  findById(id: number): ImportRow | undefined {
    return this.db.prepare('SELECT * FROM imports WHERE id = ?').get(id) as ImportRow | undefined;
  }

  listRecentForUser(userId: number, limit = 5): ImportRow[] {
    return this.db
      .prepare(
        `SELECT * FROM imports
         WHERE user_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(userId, limit) as ImportRow[];
  }
}
