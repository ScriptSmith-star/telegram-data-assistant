from __future__ import annotations

import argparse
import json
import os
import sys
from dataclasses import asdict
from pathlib import Path

from ledgerclean import __version__
from ledgerclean.report import generate_reports
from ledgerclean.transform import DEFAULT_QUARANTINE_TTL_DAYS, resolve_pii_salt
from ledgerclean.warehouse import Warehouse


def _default_db() -> str:
    return os.getenv("LEDGERCLEAN_DB", "./data/warehouse.db")


def _default_env() -> str:
    return os.getenv("LEDGERCLEAN_ENV") or os.getenv("APP_ENV") or "development"


def _default_ttl() -> int:
    raw = os.getenv("LEDGERCLEAN_QUARANTINE_TTL_DAYS", str(DEFAULT_QUARANTINE_TTL_DAYS))
    try:
        return max(1, int(raw))
    except ValueError:
        return DEFAULT_QUARANTINE_TTL_DAYS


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
    p_ing.add_argument("--env", default=_default_env(), help="Runtime environment (development|test|staging|production).")
    p_ing.add_argument("--fx-mode", choices=("offline", "live"), default=os.getenv("LEDGERCLEAN_FX_MODE", "offline"))
    p_ing.add_argument("--fx-url", default=None, help="Optional FX JSON endpoint (open.er-api or MarketPulse API).")
    p_ing.add_argument(
        "--pii-salt",
        default=os.getenv("LEDGERCLEAN_PII_SALT"),
        help="Salt for SHA-256 customer pseudonymization (required, >=32 chars in staging/production).",
    )
    p_ing.add_argument(
        "--quarantine-ttl-days",
        type=int,
        default=_default_ttl(),
        help=f"Retention period in days for sanitized quarantine rows (default: {DEFAULT_QUARANTINE_TTL_DAYS}).",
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
    p_pq.add_argument("--json", action="store_true")

    p_ver = sub.add_parser("verify", help="Verify warehouse foreign keys, duplicates, and PII hygiene.")
    p_ver.add_argument("--db", default=_default_db())
    p_ver.add_argument("--json", action="store_true")

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    wh = Warehouse(args.db)
    try:
        wh.migrate()
        if args.command == "ingest":
            in_path = Path(args.input)
            if not in_path.exists():
                print(f"Error: input path not found: {in_path}", file=sys.stderr)
                return 2
            try:
                pii_salt, is_ephemeral = resolve_pii_salt(args.pii_salt, env=args.env)
            except ValueError as exc:
                print(f"Configuration error: {exc}", file=sys.stderr)
                return 2
            if is_ephemeral:
                print(
                    "Warning: LEDGERCLEAN_PII_SALT is unset; generated an ephemeral per-run salt "
                    "(set LEDGERCLEAN_PII_SALT for deterministic pseudonymization across separate runs).",
                    file=sys.stderr,
                )
            summary = wh.ingest_path(
                in_path,
                pii_salt=pii_salt,
                env=args.env,
                fx_mode=args.fx_mode,
                fx_url=args.fx_url,
                force=args.force,
                quarantine_ttl_days=args.quarantine_ttl_days,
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
            rows = wh.list_quarantine(limit=args.limit)
            if args.json:
                print(json.dumps(rows, indent=2))
            else:
                for r in rows:
                    print(f"#{r['id']}  {r['source_file']}:{r['row_number']}  [{r['reason_code']}] {r['reason_detail']}")
            return 0

        if args.command == "purge-quarantine":
            deleted = wh.purge_quarantine(older_than_days=args.older_than_days)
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
    finally:
        wh.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
