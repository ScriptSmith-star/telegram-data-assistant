import { type AppDatabase } from '../index.js';
import { type PriceSnapshotRow } from '../types.js';

export interface InsertSnapshotInput {
  symbol: string;
  price: number;
  quote: string;
  source: string;
  ts: number;
}

export class PricesRepo {
  constructor(private readonly db: AppDatabase) {}

  insert(input: InsertSnapshotInput): void {
    this.db
      .prepare(
        `INSERT INTO price_snapshots (symbol, price, quote, source, ts)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(input.symbol, input.price, input.quote, input.source, input.ts);
  }

  insertMany(items: InsertSnapshotInput[]): void {
    if (items.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO price_snapshots (symbol, price, quote, source, ts)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const tx = this.db.transaction((rows: InsertSnapshotInput[]) => {
      for (const r of rows) {
        stmt.run(r.symbol, r.price, r.quote, r.source, r.ts);
      }
    });
    tx(items);
  }

  getLatest(symbol: string): PriceSnapshotRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM price_snapshots
         WHERE symbol = ?
         ORDER BY ts DESC, id DESC
         LIMIT 1`,
      )
      .get(symbol) as PriceSnapshotRow | undefined;
  }

  getLatestForSymbols(symbols: string[]): Record<string, PriceSnapshotRow> {
    const out: Record<string, PriceSnapshotRow> = {};
    if (symbols.length === 0) return out;
    const stmt = this.db.prepare(
      `SELECT * FROM price_snapshots
       WHERE symbol = ?
       ORDER BY ts DESC, id DESC
       LIMIT 1`,
    );
    for (const sym of symbols) {
      const row = stmt.get(sym) as PriceSnapshotRow | undefined;
      if (row) out[sym] = row;
    }
    return out;
  }

  /**
   * Returns snapshot closest to targetTs within [targetTs - windowMs, targetTs + windowMs].
   */
  getClosestTo(symbol: string, targetTs: number, windowMs: number): PriceSnapshotRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM price_snapshots
         WHERE symbol = ? AND ts >= ? AND ts <= ?
         ORDER BY ABS(ts - ?) ASC, id DESC
         LIMIT 1`,
      )
      .get(symbol, targetTs - windowMs, targetTs + windowMs, targetTs) as
      | PriceSnapshotRow
      | undefined;
  }

  listRange(symbol: string, sinceTs: number, untilTs?: number): PriceSnapshotRow[] {
    if (untilTs !== undefined) {
      return this.db
        .prepare(
          `SELECT * FROM price_snapshots
           WHERE symbol = ? AND ts >= ? AND ts <= ?
           ORDER BY ts ASC, id ASC`,
        )
        .all(symbol, sinceTs, untilTs) as PriceSnapshotRow[];
    }
    return this.db
      .prepare(
        `SELECT * FROM price_snapshots
         WHERE symbol = ? AND ts >= ?
         ORDER BY ts ASC, id ASC`,
      )
      .all(symbol, sinceTs) as PriceSnapshotRow[];
  }

  listRangeForSymbols(symbols: string[], sinceTs: number, limit = 20_000): PriceSnapshotRow[] {
    if (symbols.length === 0) return [];
    const placeholders = symbols.map(() => '?').join(', ');
    return this.db
      .prepare(
        `SELECT * FROM price_snapshots
         WHERE symbol IN (${placeholders}) AND ts >= ?
         ORDER BY ts ASC, symbol ASC
         LIMIT ?`,
      )
      .all(...symbols, sinceTs, limit) as PriceSnapshotRow[];
  }

  deleteOlderThan(cutoffTs: number): number {
    const res = this.db.prepare('DELETE FROM price_snapshots WHERE ts < ?').run(cutoffTs);
    return res.changes;
  }
}
