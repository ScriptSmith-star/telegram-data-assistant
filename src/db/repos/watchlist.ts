import { type AppDatabase } from '../index.js';
import { type WatchlistRow } from '../types.js';

export class WatchlistRepo {
  constructor(private readonly db: AppDatabase) {}

  add(userId: number, symbol: string, nowMs: number): boolean {
    const res = this.db
      .prepare('INSERT OR IGNORE INTO watchlist (user_id, symbol, created_at) VALUES (?, ?, ?)')
      .run(userId, symbol, nowMs);
    return res.changes > 0;
  }

  remove(userId: number, symbol: string): boolean {
    const res = this.db
      .prepare('DELETE FROM watchlist WHERE user_id = ? AND symbol = ?')
      .run(userId, symbol);
    return res.changes > 0;
  }

  listForUser(userId: number): WatchlistRow[] {
    return this.db
      .prepare('SELECT * FROM watchlist WHERE user_id = ? ORDER BY created_at ASC')
      .all(userId) as WatchlistRow[];
  }

  countForUser(userId: number): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM watchlist WHERE user_id = ?')
      .get(userId) as { cnt: number };
    return row.cnt;
  }

  listAllDistinctSymbols(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT w.symbol
         FROM watchlist w
         INNER JOIN users u ON u.telegram_id = w.user_id
         WHERE u.status = 'active'
         ORDER BY w.symbol ASC`,
      )
      .all() as Array<{ symbol: string }>;
    return rows.map((r) => r.symbol);
  }

  listUsersWatchingSymbol(symbol: string): Array<{ user_id: number; tz: string }> {
    return this.db
      .prepare(
        `SELECT w.user_id, u.tz
         FROM watchlist w
         INNER JOIN users u ON u.telegram_id = w.user_id
         WHERE w.symbol = ? AND u.status = 'active' AND u.notifications_enabled = 1`,
      )
      .all(symbol) as Array<{ user_id: number; tz: string }>;
  }
}
