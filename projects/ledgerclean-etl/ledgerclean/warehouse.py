from __future__ import annotations

import json
import secrets
import sqlite3
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ledgerclean.extract import DEFAULT_MAX_FILE_BYTES, discover_files, extract_file
from ledgerclean.fx import load_fx_rates
from ledgerclean.models import CleanOrder, QuarantineRecord
from ledgerclean.transform import (
    DEFAULT_QUARANTINE_TTL_DAYS,
    contains_raw_pii,
    scrub_secrets_and_pii,
    transform_rows,
    validate_pii_salt,
    validate_quarantine_ttl_days,
)

DEFAULT_MIGRATIONS_DIR = Path(__file__).resolve().parent.parent / "migrations"
DAY_MS = 86_400_000


def _split_sql_statements(sql_text: str) -> list[str]:
    """Split a SQL script into individual complete statements without implicit COMMIT."""
    stmts: list[str] = []
    buf = ""
    for line in sql_text.splitlines(keepends=True):
        stripped = line.strip()
        if not buf.strip() and (not stripped or stripped.startswith("--")):
            continue
        buf += line
        if sqlite3.complete_statement(buf):
            candidate = buf.strip()
            if candidate:
                stmts.append(candidate)
            buf = ""
    if buf.strip():
        stmts.append(buf.strip())
    return stmts


@dataclass
class RunSummary:
    run_id: str
    status: str
    files_scanned: int
    files_skipped: int
    rows_read: int
    rows_loaded: int
    rows_duplicate: int
    rows_quarantined: int
    fx_source: str


class Warehouse:
    def __init__(self, db_path: str) -> None:
        self.db_path = db_path
        if db_path != ":memory:":
            Path(db_path).expanduser().resolve().parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(db_path)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode = WAL")
        self.conn.execute("PRAGMA busy_timeout = 5000")
        self.conn.execute("PRAGMA foreign_keys = ON")

    def close(self) -> None:
        self.conn.close()

    def migrate(self, migrations_dir: Path = DEFAULT_MIGRATIONS_DIR) -> list[str]:
        now = int(time.time() * 1000)
        applied: list[str] = []
        self.conn.execute(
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
            for r in self.conn.execute("SELECT version FROM schema_migrations").fetchall()
        }
        for sql_file in sorted(migrations_dir.glob("[0-9]*_*.sql")):
            ver = sql_file.name.split("_", 1)[0]
            if ver in existing:
                continue
            statements = _split_sql_statements(sql_file.read_text(encoding="utf-8"))
            if self.conn.in_transaction:
                self.conn.commit()
            prev_iso = self.conn.isolation_level
            self.conn.isolation_level = None
            try:
                self.conn.execute("BEGIN IMMEDIATE")
                for stmt in statements:
                    self.conn.execute(stmt)
                self.conn.execute(
                    "INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (?, ?, ?)",
                    (ver, sql_file.name, now),
                )
                self.conn.execute("COMMIT")
            except Exception:
                self.conn.execute("ROLLBACK")
                raise
            finally:
                self.conn.isolation_level = prev_iso
            applied.append(sql_file.name)
        return applied

    def has_watermark(self, sha256: str) -> bool:
        row = self.conn.execute(
            "SELECT 1 FROM file_watermarks WHERE file_sha256 = ?", (sha256,)
        ).fetchone()
        return row is not None

    def load_file_batch(
        self,
        *,
        run_id: str,
        filename: str,
        sha256: str,
        rows_read: int,
        orders: list[CleanOrder],
        quarantined: list[QuarantineRecord],
        now_ms: int,
        quarantine_ttl_days: int = DEFAULT_QUARANTINE_TTL_DAYS,
    ) -> tuple[int, int]:
        loaded = 0
        dups = 0
        ttl = validate_quarantine_ttl_days(quarantine_ttl_days)
        expires_at_ms = now_ms + ttl * DAY_MS
        with self.conn:
            for o in orders:
                self.conn.execute(
                    """
                    INSERT OR IGNORE INTO dim_dates (date_key, year, month, day, quarter, year_month)
                    VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (o.date_key, o.year, o.month, o.day, o.quarter, o.year_month),
                )
                self.conn.execute(
                    """
                    INSERT OR IGNORE INTO dim_products (sku, product_name, category)
                    VALUES (?, ?, ?)
                    """,
                    (o.sku, o.product_name, o.category),
                )
                if o.customer_hash and o.email_masked:
                    self.conn.execute(
                        """
                        INSERT OR IGNORE INTO dim_customers (customer_hash, email_masked, first_seen_date, region)
                        VALUES (?, ?, ?, ?)
                        """,
                        (o.customer_hash, o.email_masked, o.date_key, o.region),
                    )
                cur = self.conn.execute(
                    """
                    INSERT OR IGNORE INTO fact_orders (
                        order_id, date_key, customer_hash, sku, region, channel,
                        quantity, original_amount, currency, fx_rate_to_usd, amount_usd,
                        status, note, source_file, run_id, loaded_at_ms
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        o.order_id, o.date_key, o.customer_hash, o.sku, o.region, o.channel,
                        o.quantity, o.original_amount, o.currency, o.fx_rate_to_usd, o.amount_usd,
                        o.status, o.note, o.source_file, run_id, now_ms,
                    ),
                )
                if cur.rowcount == 1:
                    loaded += 1
                else:
                    dups += 1

            for q in quarantined:
                self.conn.execute(
                    """
                    INSERT INTO quarantine_rows (
                        run_id, source_file, row_number, reason_code, reason_detail, raw_json, created_at_ms, expires_at_ms
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        run_id,
                        q.source_file,
                        q.row_number,
                        q.reason_code,
                        q.reason_detail,
                        json.dumps(q.raw),
                        now_ms,
                        expires_at_ms,
                    ),
                )

            self.conn.execute(
                """
                INSERT OR REPLACE INTO file_watermarks (file_sha256, filename, run_id, rows_read, processed_at_ms)
                VALUES (?, ?, ?, ?, ?)
                """,
                (sha256, filename, run_id, rows_read, now_ms),
            )
        return loaded, dups

    def ingest_path(
        self,
        input_path: Path,
        *,
        pii_salt: str,
        env: str = "development",
        fx_mode: str = "offline",
        fx_url: str | None = None,
        fx_api_key: str | None = None,
        allow_fx_fallback: bool = False,
        force: bool = False,
        quarantine_ttl_days: int = DEFAULT_QUARANTINE_TTL_DAYS,
        max_file_bytes: int = DEFAULT_MAX_FILE_BYTES,
        fx_rates_override: dict[str, float] | None = None,
    ) -> RunSummary:
        validate_pii_salt(pii_salt, env=env)
        validate_quarantine_ttl_days(quarantine_ttl_days)
        self.migrate()
        now_ms = int(time.time() * 1000)
        run_id = f"run_{secrets.token_hex(6)}"
        files = discover_files(input_path)

        if fx_rates_override is not None:
            fx_rates, fx_source = fx_rates_override, "override"
        else:
            fx_rates, fx_source = load_fx_rates(
                mode=fx_mode,
                fx_url=fx_url,
                api_key=fx_api_key,
                fallback_to_offline=allow_fx_fallback,
            )

        with self.conn:
            self.conn.execute(
                "INSERT INTO etl_runs (run_id, started_at_ms, status, fx_source) VALUES (?, ?, 'running', ?)",
                (run_id, now_ms, fx_source),
            )

        files_scanned = len(files)
        files_skipped = 0
        rows_read = 0
        rows_loaded = 0
        rows_duplicate = 0
        rows_quarantined = 0

        try:
            for fpath in files:
                extracted = extract_file(fpath, max_file_bytes=max_file_bytes)
                if not force and self.has_watermark(extracted.sha256):
                    files_skipped += 1
                    continue
                rows_read += len(extracted.rows)
                clean, quarantined = transform_rows(
                    extracted.rows,
                    source_file=extracted.filename,
                    fx_rates=fx_rates,
                    pii_salt=pii_salt,
                )
                loaded, dups = self.load_file_batch(
                    run_id=run_id,
                    filename=extracted.filename,
                    sha256=extracted.sha256,
                    rows_read=len(extracted.rows),
                    orders=clean,
                    quarantined=quarantined,
                    now_ms=int(time.time() * 1000),
                    quarantine_ttl_days=quarantine_ttl_days,
                )
                rows_loaded += loaded
                rows_duplicate += dups
                rows_quarantined += len(quarantined)

            status = "partial" if rows_quarantined > 0 else "success"
            with self.conn:
                self.conn.execute(
                    """
                    UPDATE etl_runs
                    SET finished_at_ms = ?, status = ?, files_scanned = ?, files_skipped = ?,
                        rows_read = ?, rows_loaded = ?, rows_duplicate = ?, rows_quarantined = ?
                    WHERE run_id = ?
                    """,
                    (
                        int(time.time() * 1000), status, files_scanned, files_skipped,
                        rows_read, rows_loaded, rows_duplicate, rows_quarantined, run_id,
                    ),
                )
        except Exception as exc:
            safe_err = scrub_secrets_and_pii(f"{type(exc).__name__}: {exc}")[:500]
            with self.conn:
                self.conn.execute(
                    "UPDATE etl_runs SET finished_at_ms = ?, status = 'failed', error_message = ? WHERE run_id = ?",
                    (int(time.time() * 1000), safe_err, run_id),
                )
            raise

        return RunSummary(
            run_id=run_id,
            status=status,
            files_scanned=files_scanned,
            files_skipped=files_skipped,
            rows_read=rows_read,
            rows_loaded=rows_loaded,
            rows_duplicate=rows_duplicate,
            rows_quarantined=rows_quarantined,
            fx_source=fx_source,
        )

    def list_runs(self, limit: int = 20) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            "SELECT * FROM etl_runs ORDER BY started_at_ms DESC LIMIT ?", (limit,)
        ).fetchall()
        return [dict(r) for r in rows]

    def list_quarantine(self, limit: int = 50) -> list[dict[str, Any]]:
        rows = self.conn.execute(
            "SELECT * FROM quarantine_rows ORDER BY id DESC LIMIT ?", (limit,)
        ).fetchall()
        return [dict(r) for r in rows]

    def purge_quarantine(
        self,
        *,
        older_than_days: int | None = None,
        include_unbounded: bool = False,
        now_ms: int | None = None,
    ) -> int:
        ref_ms = now_ms if now_ms is not None else int(time.time() * 1000)
        with self.conn:
            if older_than_days is not None:
                if older_than_days < 0:
                    raise ValueError("older_than_days must be >= 0")
                cutoff = ref_ms - older_than_days * DAY_MS
                cur = self.conn.execute("DELETE FROM quarantine_rows WHERE created_at_ms <= ?", (cutoff,))
            elif include_unbounded:
                legacy_cutoff = ref_ms - DEFAULT_QUARANTINE_TTL_DAYS * DAY_MS
                cur = self.conn.execute(
                    """
                    DELETE FROM quarantine_rows
                    WHERE (expires_at_ms IS NOT NULL AND expires_at_ms <= ?)
                       OR (expires_at_ms IS NULL AND created_at_ms <= ?)
                    """,
                    (ref_ms, legacy_cutoff),
                )
            else:
                cur = self.conn.execute(
                    "DELETE FROM quarantine_rows WHERE expires_at_ms IS NOT NULL AND expires_at_ms <= ?",
                    (ref_ms,),
                )
        return max(0, cur.rowcount)

    def verify_integrity(self) -> dict[str, Any]:
        fk_issues = self.conn.execute("PRAGMA foreign_key_check").fetchall()
        dup_orders = int(
            self.conn.execute(
                "SELECT COUNT(*) FROM (SELECT order_id FROM fact_orders GROUP BY order_id HAVING COUNT(*) > 1)"
            ).fetchone()[0]
        )
        unmasked_fact = 0
        for row in self.conn.execute("SELECT order_id, customer_hash, note FROM fact_orders").fetchall():
            if any(contains_raw_pii(str(row[k] or "")) for k in ("order_id", "customer_hash", "note")):
                unmasked_fact += 1
        for row in self.conn.execute("SELECT email_masked, customer_hash FROM dim_customers").fetchall():
            if contains_raw_pii(str(row["email_masked"] or "")) or contains_raw_pii(str(row["customer_hash"] or "")):
                unmasked_fact += 1

        unmasked_products = 0
        for row in self.conn.execute("SELECT sku, product_name, category FROM dim_products").fetchall():
            if any(contains_raw_pii(str(row[k] or "")) for k in ("sku", "product_name", "category")):
                unmasked_products += 1

        unmasked_quarantine = 0
        for row in self.conn.execute("SELECT reason_detail, raw_json FROM quarantine_rows").fetchall():
            if contains_raw_pii(str(row["reason_detail"] or "")) or contains_raw_pii(str(row["raw_json"] or "")):
                unmasked_quarantine += 1

        unmasked_runs = 0
        for row in self.conn.execute("SELECT error_message, fx_source FROM etl_runs").fetchall():
            if contains_raw_pii(str(row["error_message"] or "")) or contains_raw_pii(str(row["fx_source"] or "")):
                unmasked_runs += 1

        unbounded_quarantine = int(
            self.conn.execute("SELECT COUNT(*) FROM quarantine_rows WHERE expires_at_ms IS NULL").fetchone()[0]
        )

        totals = self.conn.execute(
            """
            SELECT
                (SELECT COUNT(*) FROM fact_orders) AS fact_orders,
                (SELECT COUNT(*) FROM dim_customers) AS dim_customers,
                (SELECT COUNT(*) FROM dim_products) AS dim_products,
                (SELECT COUNT(*) FROM dim_dates) AS dim_dates,
                (SELECT COUNT(*) FROM quarantine_rows) AS quarantine_rows,
                (SELECT COUNT(*) FROM etl_runs) AS etl_runs,
                (SELECT COUNT(*) FROM file_watermarks) AS file_watermarks
            """
        ).fetchone()
        ok = (
            len(fk_issues) == 0
            and dup_orders == 0
            and unmasked_fact == 0
            and unmasked_products == 0
            and unmasked_quarantine == 0
            and unmasked_runs == 0
        )
        return {
            "ok": ok,
            "foreign_key_violations": len(fk_issues),
            "duplicate_order_ids": dup_orders,
            "unmasked_pii_in_fact": unmasked_fact,
            "unmasked_pii_in_products": unmasked_products,
            "unmasked_pii_in_quarantine": unmasked_quarantine,
            "unmasked_pii_in_runs": unmasked_runs,
            "unbounded_quarantine_rows": unbounded_quarantine,
            "counts": dict(totals),
        }
