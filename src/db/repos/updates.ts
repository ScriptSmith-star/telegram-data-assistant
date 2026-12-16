import { type AppDatabase } from '../index.js';

export class UpdatesRepo {
  constructor(private readonly db: AppDatabase) {}

  /**
   * Returns true if the update_id was newly recorded; false if it was already processed.
   */
  markProcessed(updateId: number, nowMs: number): boolean {
    const res = this.db
      .prepare('INSERT OR IGNORE INTO processed_updates (update_id, processed_at) VALUES (?, ?)')
      .run(updateId, nowMs);
    return res.changes > 0;
  }

  getMaxUpdateId(): number {
    const row = this.db
      .prepare('SELECT MAX(update_id) AS max_id FROM processed_updates')
      .get() as { max_id: number | null };
    return row.max_id ?? 0;
  }

  deleteOlderThan(cutoffMs: number): number {
    const res = this.db
      .prepare('DELETE FROM processed_updates WHERE processed_at < ?')
      .run(cutoffMs);
    return res.changes;
  }
}
