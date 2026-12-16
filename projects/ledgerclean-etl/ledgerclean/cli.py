from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
from dataclasses import asdict
from pathlib import Path

import httpx

from ledgerclean import __version__
from ledgerclean.extract import DEFAULT_MAX_FILE_BYTES
from ledgerclean.report import generate_reports
from ledgerclean.transform import (
    DEFAULT_QUARANTINE_TTL_DAYS,
    resolve_pii_salt,
    scrub_secrets_and_pii,
    validate_quarantine_ttl_days,
)
from ledgerclean.warehouse import Warehouse


def _default_db() -> str:
    return os.getenv("LEDGERCLEAN_DB", "./data/warehouse.db")


def _default_env() -> str:
    return os.getenv("LEDGERCLEAN_ENV") or os.getenv("APP_ENV") or "development"


def _resolve_ttl_days(cli_value: int | None) -> int:
    if cli_value is not None:
        return validate_quarantine_ttl_days(cli_value)
    raw = os.getenv("LEDGERCLEAN_QUARANTINE_TTL_DAYS")
    if raw is None or not raw.strip():
        return DEFAULT_QUARANTINE_TTL_DAYS
    try:
        parsed = int(raw.strip())
    except ValueError as exc:
        raise ValueError(
            f"Invalid LEDGERCLEAN_QUARANTINE_TTL_DAYS={raw!r}: expected an integer between 1 and 3650."
        ) from exc
    return validate_quarantine_ttl_days(parsed)


def _read_salt_file(salt_file: str) -> str:
    p = Path(salt_file)
    if not p.is_file():
        raise ValueError(f"PII salt file not found: {p}")
    return p.read_text(encoding="utf-8").strip()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="ledgerclean",
        description="Idempotent multi-currency ETL pipeline with sanitized quarantine dead-lettering and SQLite star schema.",
    )
    parser.add_argument("--version", action="version", version=f"ledgerclean {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    p_ing = sub.add_parser("ingest", help="Ingest CSV/TSV/JSON/JSONL files into the SQLite warehouse.")
    p_ing.add_argument("--input", required=True, help="File or directory path containing input files.")
    p_ing.add_argument("--db", default=_default_db(), help="SQLite database path.")
    p_ing.add_argument(
        "--env",
        default=_default_env(),
        help="Runtime environment (development|test|staging|production).",
    )
    p_ing.add_argument(
        "--fx-mode",
        choices=("offline", "live"),
        default=os.getenv("LEDGERCLEAN_FX_MODE", "offline"),
    )
    p_ing.add_argument(
        "--fx-url",
        default=None,
        help="Optional FX JSON endpoint (open.er-api or MarketPulse API). Pass auth via LEDGERCLEAN_FX_API_KEY env var.",
    )
    p_ing.add_argument(
        "--fx-fallback",
        action="store_true",
        help="Fall back to offline FX table if remote FX fetch fails (default: fail closed).",
    )
    p_ing.add_argument(
        "--pii-salt-file",
        default=None,
        help="Path to a file containing the SHA-256 pseudonymization salt (preferred alternative: LEDGERCLEAN_PII_SALT env var).",
    )
    p_ing.add_argument(
        "--quarantine-ttl-days",
        type=int,
        default=None,
        help=f"Retention period in days (1-3650) for sanitized quarantine rows (default: LEDGERCLEAN_QUARANTINE_TTL_DAYS or {DEFAULT_QUARANTINE_TTL_DAYS}).",
    )
    p_ing.add_argument(
        "--max-file-bytes",
        type=int,
        default=DEFAULT_MAX_FILE_BYTES,
        help=f"Maximum allowed size per input file in bytes (default: {DEFAULT_MAX_FILE_BYTES}).",
    )
    p_ing.add_argument("--force", action="store_true", help="Re-process files even if SHA-256 watermark exists.")
    p_ing.add_argument("--json", action="store_true", help="Print run summary as JSON.")

    p_rep = sub.add_parser("report", help="Generate HTML, Markdown, CSV, and JSON reports from the warehouse.")
    p_rep.add_argument("--db", default=_default_db())
    p_rep.add_argument("--out", default="./out", help="Output directory for generated reports.")
    p_rep.add_argument("--json", action="store_true")

    p_runs = sub.add_parser("runs", help="List recent ETL runs.")
    p_runs.add_argument("--db", default=_default_db())
    p_runs.add_argument("--limit", type=int, default=20)
    p_runs.add_argument("--json", action="store_true")

    p_q = sub.add_parser("quarantine", help="Inspect sanitized quarantined rows.")
    p_q.add_argument("--db", default=_default_db())
    p_q.add_argument("--limit", type=int, default=50)
    p_q.add_argument("--json", action="store_true")

    p_pq = sub.add_parser("purge-quarantine", help="Delete expired quarantined rows (or rows older than N days).")
    p_pq.add_argument("--db", default=_default_db())
    p_pq.add_argument("--older-than-days", type=int, default=None)
    p_pq.add_argument(
        "--include-unbounded",
        action="store_true",
        help="Also delete legacy rows whose expires_at_ms is NULL once older than the default 30-day TTL.",
    )
    p_pq.add_argument("--json", action="store_true")

    p_ver = sub.add_parser("verify", help="Verify warehouse foreign keys, duplicates, and PII hygiene.")
    p_ver.add_argument("--db", default=_default_db())
    p_ver.add_argument("--json", action="store_true")

    return parser


def main(argv: list[str] | None = None) -> int:
    raw_argv = sys.argv[1:] if argv is None else list(argv)
    # Reject passing the raw salt via CLI argument so it is never exposed in process listings (ps / /proc).
    if any(tok == "--pii-salt" or tok.startswith("--pii-salt=") for tok in raw_argv):
        print(
            "Configuration error: --pii-salt is disabled to prevent leaking secrets in process arguments. "
            "Provide the salt via the LEDGERCLEAN_PII_SALT environment variable or --pii-salt-file <path>.",
            file=sys.stderr,
        )
        return 2

    parser = build_parser()
    args = parser.parse_args(raw_argv)

    try:
        wh = Warehouse(args.db)
    except (OSError, sqlite3.Error) as exc:
        print(f"Database error: {scrub_secrets_and_pii(str(exc))}", file=sys.stderr)
        return 1

    try:
        wh.migrate()
        if args.command == "ingest":
            in_path = Path(args.input)
            if not in_path.exists():
                print(f"Error: input path not found: {in_path}", file=sys.stderr)
                return 2
            if args.max_file_bytes < 1024:
                print("Configuration error: --max-file-bytes must be at least 1024.", file=sys.stderr)
                return 2
            try:
                ttl_days = _resolve_ttl_days(args.quarantine_ttl_days)
                if args.pii_salt_file:
                    raw_salt: str | None = _read_salt_file(args.pii_salt_file)
                else:
                    raw_salt = os.getenv("LEDGERCLEAN_PII_SALT")
                pii_salt, is_ephemeral = resolve_pii_salt(raw_salt, env=args.env)
            except (ValueError, OSError) as exc:
                print(f"Configuration error: {scrub_secrets_and_pii(str(exc))}", file=sys.stderr)
                return 2
            if is_ephemeral:
                print(
                    "Warning: LEDGERCLEAN_PII_SALT is unset; generated an ephemeral per-run salt "
                    "(set LEDGERCLEAN_PII_SALT for deterministic pseudonymization across separate runs).",
                    file=sys.stderr,
                )
            fx_api_key = os.getenv("LEDGERCLEAN_FX_API_KEY") or None
            summary = wh.ingest_path(
                in_path,
                pii_salt=pii_salt,
                env=args.env,
                fx_mode=args.fx_mode,
                fx_url=args.fx_url,
                fx_api_key=fx_api_key,
                allow_fx_fallback=args.fx_fallback,
                force=args.force,
                quarantine_ttl_days=ttl_days,
                max_file_bytes=args.max_file_bytes,
            )
            if args.json:
                print(json.dumps(asdict(summary), indent=2))
            else:
                print(
                    f"Run {summary.run_id} [{summary.status}] | files={summary.files_scanned} "
                    f"(skipped={summary.files_skipped}) | read={summary.rows_read} "
                    f"loaded={summary.rows_loaded} dup={summary.rows_duplicate} "
                    f"quarantined={summary.rows_quarantined} | fx={summary.fx_source}"
                )
            return 0

        if args.command == "report":
            out_dir = Path(args.out)
            rep = generate_reports(wh, out_dir)
            if args.json:
                print(json.dumps(rep, indent=2))
            else:
                k = rep["kpis"]
                print(
                    f"Reports written to {out_dir} | gross=${k['gross_revenue_usd']:,.2f} "
                    f"net=${k['net_revenue_usd']:,.2f} paid={k['paid_orders']} dq={k['data_quality_score_pct']:.1f}%"
                )
            return 0

        if args.command == "runs":
            if args.limit < 1 or args.limit > 1000:
                print("Configuration error: --limit must be between 1 and 1000.", file=sys.stderr)
                return 2
            runs = wh.list_runs(limit=args.limit)
            if args.json:
                print(json.dumps(runs, indent=2))
            else:
                for r in runs:
                    print(
                        f"{r['run_id']}  {r['status']:7s}  files={r['files_scanned']}/{r['files_skipped']}skip  "
                        f"read={r['rows_read']} loaded={r['rows_loaded']} dup={r['rows_duplicate']} q={r['rows_quarantined']}"
                    )
            return 0

        if args.command == "quarantine":
            if args.limit < 1 or args.limit > 1000:
                print("Configuration error: --limit must be between 1 and 1000.", file=sys.stderr)
                return 2
            rows = wh.list_quarantine(limit=args.limit)
            if args.json:
                print(json.dumps(rows, indent=2))
            else:
                for r in rows:
                    print(f"#{r['id']}  {r['source_file']}:{r['row_number']}  [{r['reason_code']}] {r['reason_detail']}")
            return 0

        if args.command == "purge-quarantine":
            if args.older_than_days is not None and args.older_than_days < 0:
                print("Configuration error: --older-than-days must be >= 0.", file=sys.stderr)
                return 2
            deleted = wh.purge_quarantine(
                older_than_days=args.older_than_days,
                include_unbounded=args.include_unbounded,
            )
            if args.json:
                print(json.dumps({"deleted": deleted}))
            else:
                print(f"Purged {deleted} quarantine row(s).")
            return 0

        if args.command == "verify":
            res = wh.verify_integrity()
            if args.json:
                print(json.dumps(res, indent=2))
            else:
                print(f"Integrity OK: {res['ok']} | counts={res['counts']}")
            return 0 if res["ok"] else 1
    except (ValueError, OSError) as exc:
        print(f"Error: {scrub_secrets_and_pii(str(exc))}", file=sys.stderr)
        return 2
    except (httpx.HTTPError, sqlite3.Error) as exc:
        print(f"Runtime error: {scrub_secrets_and_pii(str(exc))}", file=sys.stderr)
        return 1
    finally:
        wh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
