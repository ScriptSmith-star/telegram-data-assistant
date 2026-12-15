from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DEFAULT_MIGRATIONS_DIR = Path(__file__).resolve().parent.parent / "migrations"


@dataclass(frozen=True)
class SnapshotRecord:
    symbol: str
    price: float
    quote: str
    source: str
    ts_ms: int


class Database:
    def __init__(self, db_path: str) -> None:
        self.db_path = db_path
        self._lock = threading.RLock()
        if db_path != ":memory:":
            Path(db_path).expanduser().resolve().parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._closed = False
        self._conn.execute("PRAGMA journal_mode = WAL")
        self._conn.execute("PRAGMA busy_timeout = 5000")
        self._conn.execute("PRAGMA foreign_keys = ON")
        self._conn.execute("PRAGMA synchronous = NORMAL")

    def close(self) -> None:
        with self._lock:
            if not self._closed:
                self._conn.close()
                self._closed = True

    def health_check(self) -> bool:
        with self._lock:
            if self._closed:
                return False
            try:
                row = self._conn.execute("SELECT 1 AS ok").fetchone()
                return bool(row is not None and row["ok"] == 1)
            except sqlite3.Error:
                return False

    def size_bytes(self) -> int:
        if self.db_path != ":memory:" and os.path.exists(self.db_path):
            total = os.path.getsize(self.db_path)
            for suffix in ("-wal", "-shm"):
                sidecar = f"{self.db_path}{suffix}"
                if os.path.exists(sidecar):
                    total += os.path.getsize(sidecar)
            return total
        with self._lock:
            if self._closed:
                return 0
            pages = int(self._conn.execute("PRAGMA page_count").fetchone()[0])
            page_size = int(self._conn.execute("PRAGMA page_size").fetchone()[0])
            return pages * page_size

    def migrate(self, migrations_dir: Path = DEFAULT_MIGRATIONS_DIR) -> list[str]:
        now_ms = int(time.time() * 1000)
        applied: list[str] = []
        with self._lock:
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS schema_migrations (
                    version TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    applied_at_ms INTEGER NOT NULL
                )
                """
            )
            existing = {
                str(r["version"])
                for r in self._conn.execute("SELECT version FROM schema_migrations").fetchall()
            }
            for sql_file in sorted(migrations_dir.glob("[0-9]*_*.sql")):
                version = sql_file.name.split("_", 1)[0]
                if version in existing:
                    continue
                sql = sql_file.read_text(encoding="utf-8")
                with self._conn:
                    self._conn.executescript(sql)
                    self._conn.execute(
                        "INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?, ?, ?)",
                        (version, sql_file.name, now_ms),
                    )
                applied.append(sql_file.name)
        return applied

    # --- Snapshots ---

    def insert_snapshots(self, items: list[SnapshotRecord]) -> int:
        if not items:
            return 0
        inserted = 0
        with self._lock, self._conn:
            for item in items:
                cur = self._conn.execute(
                    """
                    INSERT OR IGNORE INTO price_snapshots (symbol, price, quote, source, ts_ms)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (item.symbol, item.price, item.quote, item.source, item.ts_ms),
                )
                inserted += max(0, cur.rowcount)
        return inserted

    def get_latest_snapshot(self, symbol: str) -> SnapshotRecord | None:
        with self._lock:
            row = self._conn.execute(
                """
                SELECT symbol, price, quote, source, ts_ms
                FROM price_snapshots
                WHERE symbol = ?
                ORDER BY ts_ms DESC, id DESC
                LIMIT 1
                """,
                (symbol,),
            ).fetchone()
        if row is None:
            return None
        return SnapshotRecord(
            symbol=str(row["symbol"]),
            price=float(row["price"]),
            quote=str(row["quote"]),
            source=str(row["source"]),
            ts_ms=int(row["ts_ms"]),
        )

    def get_closest_snapshot(
        self, symbol: str, target_ts_ms: int, window_ms: int
    ) -> SnapshotRecord | None:
        with self._lock:
            row = self._conn.execute(
                """
                SELECT symbol, price, quote, source, ts_ms
                FROM price_snapshots
                WHERE symbol = ? AND ts_ms BETWEEN ? AND ?
                ORDER BY ABS(ts_ms - ?) ASC, id DESC
                LIMIT 1
                """,
                (symbol, target_ts_ms - window_ms, target_ts_ms + window_ms, target_ts_ms),
            ).fetchone()
        if row is None:
            return None
        return SnapshotRecord(
            symbol=str(row["symbol"]),
            price=float(row["price"]),
            quote=str(row["quote"]),
            source=str(row["source"]),
            ts_ms=int(row["ts_ms"]),
        )

    def list_snapshots_since(self, symbol: str, since_ms: int) -> list[SnapshotRecord]:
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT symbol, price, quote, source, ts_ms
                FROM price_snapshots
                WHERE symbol = ? AND ts_ms >= ?
                ORDER BY ts_ms ASC, id ASC
                """,
                (symbol, since_ms),
            ).fetchall()
        return [
            SnapshotRecord(
                symbol=str(r["symbol"]),
                price=float(r["price"]),
                quote=str(r["quote"]),
                source=str(r["source"]),
                ts_ms=int(r["ts_ms"]),
            )
            for r in rows
        ]

    # --- Datasets ---

    def save_dataset(
        self,
        *,
        dataset_id: str,
        filename: str,
        rows_count: int,
        columns_count: int,
        duplicate_rows: int,
        delimiter: str,
        summary: dict[str, Any],
        stored_rows: list[dict[str, str]],
        created_at_ms: int,
    ) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                """
                INSERT INTO datasets (
                    id, filename, rows_count, columns_count, duplicate_rows,
                    delimiter, summary_json, created_at_ms
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    dataset_id,
                    filename,
                    rows_count,
                    columns_count,
                    duplicate_rows,
                    delimiter,
                    json.dumps(summary),
                    created_at_ms,
                ),
            )
            self._conn.executemany(
                "INSERT INTO dataset_rows (dataset_id, row_index, row_json) VALUES (?, ?, ?)",
                [(dataset_id, idx, json.dumps(r)) for idx, r in enumerate(stored_rows)],
            )

    def list_datasets(self, limit: int = 50, offset: int = 0) -> tuple[list[dict[str, Any]], int]:
        with self._lock:
            total = int(self._conn.execute("SELECT COUNT(*) FROM datasets").fetchone()[0])
            rows = self._conn.execute(
                """
                SELECT id, filename, rows_count, columns_count, duplicate_rows, delimiter, created_at_ms
                FROM datasets
                ORDER BY created_at_ms DESC
                LIMIT ? OFFSET ?
                """,
                (limit, offset),
            ).fetchall()
        return [dict(r) for r in rows], total

    def get_dataset(self, dataset_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM datasets WHERE id = ?", (dataset_id,)
            ).fetchone()
        if row is None:
            return None
        data = dict(row)
        data["summary"] = json.loads(str(data.pop("summary_json")))
        return data

    def get_dataset_rows(self, dataset_id: str) -> list[dict[str, str]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT row_json FROM dataset_rows WHERE dataset_id = ? ORDER BY row_index ASC",
                (dataset_id,),
            ).fetchall()
        return [json.loads(str(r["row_json"])) for r in rows]

    def delete_dataset(self, dataset_id: str) -> bool:
        with self._lock, self._conn:
            cur = self._conn.execute("DELETE FROM datasets WHERE id = ?", (dataset_id,))
            return cur.rowcount > 0

    def count_datasets(self) -> int:
        with self._lock:
            return int(self._conn.execute("SELECT COUNT(*) FROM datasets").fetchone()[0])

    # --- Events ---

    def record_event(
        self,
        *,
        ts_ms: int,
        level: str,
        event_type: str,
        message: str,
        error_id: str | None = None,
        request_id: str | None = None,
        data: dict[str, Any] | None = None,
    ) -> None:
        with self._lock:
            if self._closed:
                return
            try:
                with self._conn:
                    self._conn.execute(
                        """
                        INSERT INTO api_events (ts_ms, level, event_type, error_id, request_id, message, data_json)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            ts_ms,
                            level,
                            event_type,
                            error_id,
                            request_id,
                            message,
                            json.dumps(data) if data is not None else None,
                        ),
                    )
            except sqlite3.Error:
                return

    def list_recent_errors(self, limit: int = 20) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT id, ts_ms, level, event_type, error_id, request_id, message, data_json
                FROM api_events
                WHERE level = 'ERROR'
                ORDER BY ts_ms DESC, id DESC
                LIMIT ?
                """,
                (limit,),
            ).fetchall()
        out: list[dict[str, Any]] = []
        for r in rows:
            item = dict(r)
            raw = item.pop("data_json", None)
            item["data"] = json.loads(str(raw)) if raw else None
            out.append(item)
        return out
