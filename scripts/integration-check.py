#!/usr/bin/env python3
"""Cross-module integration check: LedgerClean ETL -> MarketPulse API -> Telegram Data Assistant.

IMPORTANT:
- Telegram Data Assistant is exercised via its offline MockTelegramTransport simulator
  (`--check-csv` structured JSON mode), NOT against the live Telegram Bot API.
- MarketPulse API is run with APP_ENV=production (verifying mandatory API_KEY, disabled docs,
  and default PROVIDER=live with explicit mock rejection), with MockMarketClient explicitly
  injected via `upstream_client` so this script runs deterministically offline.
"""

from __future__ import annotations

import asyncio
import csv
import io
import json
import os
import re
import secrets
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "projects" / "ledgerclean-etl"))
sys.path.insert(0, str(ROOT / "projects" / "marketpulse-api"))

import httpx
from ledgerclean.cli import main as lc_main
from ledgerclean.extract import discover_files
from ledgerclean.models import COLUMN_ALIASES
from ledgerclean.report import generate_reports
from ledgerclean.warehouse import Warehouse
from marketpulse.app import create_app
from marketpulse.config import Settings
from marketpulse.market_client import MockMarketClient
from pydantic import ValidationError

_EMAIL_OR_AT_RE = re.compile(r"[^\s,;\"'<>]*@[^\s,;\"'<>]*")
_EMAIL_CANON_KEYS = {k for k, v in COLUMN_ALIASES.items() if v == "customer_email"}


def _sim_cmd(*args: str) -> list[str]:
    dist_sim = ROOT / "dist" / "simulate.js"
    base = ["node", str(dist_sim)] if dist_sim.exists() else ["npx", "tsx", "src/simulate.ts"]
    return [*base, *args]


def _extract_sample_email_tokens(samples_dir: Path) -> set[str]:
    """Dynamically extract all valid/malformed email tokens and raw email-column values from samples."""
    tokens: set[str] = set()
    for fpath in discover_files(samples_dir):
        text = fpath.read_text(encoding="utf-8-sig")
        for m in _EMAIL_OR_AT_RE.finditer(text):
            tok = m.group(0).strip()
            if len(tok) >= 3 and tok != "@":
                tokens.add(tok)
        ext = fpath.suffix.lower()
        if ext in (".csv", ".tsv"):
            first = text.splitlines()[0] if text.splitlines() else ""
            delim = "\t" if ext == ".tsv" else (";" if first.count(";") > first.count(",") else ",")
            for row in csv.DictReader(io.StringIO(text), delimiter=delim):
                for k, v in row.items():
                    if k and re.sub(r"[\s\-]+", "_", k.strip().lower()) in _EMAIL_CANON_KEYS:
                        val = (v or "").strip()
                        if val:
                            tokens.add(val)
        elif ext in (".json", ".jsonl"):
            lines = text.splitlines() if ext == ".jsonl" else [text]
            for ln in lines:
                ln_s = ln.strip()
                if not ln_s:
                    continue
                try:
                    parsed = json.loads(ln_s)
                except json.JSONDecodeError:
                    continue
                objs = parsed if isinstance(parsed, list) else (parsed.get("records", [parsed]) if isinstance(parsed, dict) else [])
                for obj in objs:
                    if isinstance(obj, dict):
                        for k, v in obj.items():
                            if re.sub(r"[\s\-]+", "_", str(k).strip().lower()) in _EMAIL_CANON_KEYS:
                                val = str(v or "").strip()
                                if val:
                                    tokens.add(val)
    return tokens


async def _run_subproc(cmd: list[str], *, env: dict[str, str] | None = None, limit_sec: int = 30) -> subprocess.CompletedProcess[str]:
    return await asyncio.to_thread(
        subprocess.run,
        cmd,
        cwd=str(ROOT),
        env=env,
        text=True,
        capture_output=True,
        timeout=limit_sec,
        check=False,
    )


async def main() -> int:
    with tempfile.TemporaryDirectory(prefix="portfolio-int-") as tmp:
        tmp_path = Path(tmp)
        wh_db = tmp_path / "warehouse.db"
        out_dir = tmp_path / "out"
        samples_dir = ROOT / "projects" / "ledgerclean-etl" / "samples"
        strong_salt = secrets.token_hex(32)
        strong_api_key = secrets.token_urlsafe(36)

        # 0. Fail-closed checks in staging and production modes
        assert lc_main(["ingest", "--input", str(samples_dir), "--db", str(wh_db), "--env", "production"]) == 2
        assert lc_main(["ingest", "--input", str(samples_dir), "--db", str(wh_db), "--env", "staging"]) == 2
        assert lc_main(["ingest", "--input", str(samples_dir), "--db", str(wh_db), "--pii-salt", strong_salt]) == 2

        mp_prod_cfg = Settings(app_env="production", database_path=str(tmp_path / "mp.db"), api_key=strong_api_key)
        assert mp_prod_cfg.provider == "live", "MarketPulse must default to provider=live in production"
        try:
            Settings(app_env="production", database_path=str(tmp_path / "mp.db"), api_key=strong_api_key, provider="mock")
        except ValidationError:
            pass
        else:
            raise AssertionError("MarketPulse must reject provider=mock in production")

        dist_main = ROOT / "dist" / "main.js"
        if dist_main.exists():
            for strict_env in ("production", "staging"):
                env_copy = {**os.environ, "NODE_ENV": strict_env}
                env_copy.pop("BOT_TOKEN", None)
                env_copy.pop("OWNER_TELEGRAM_ID", None)
                proc = await _run_subproc(["node", str(dist_main)], env=env_copy, limit_sec=15)
                assert proc.returncode != 0, f"Bot must exit non-zero in {strict_env} without BOT_TOKEN"

        # 1. LedgerClean ETL ingests 3 messy multi-currency files & generates reports (production env + strong salt)
        sample_email_tokens = _extract_sample_email_tokens(samples_dir)
        assert len(sample_email_tokens) >= 20, f"Expected >=20 sample email tokens, got {len(sample_email_tokens)}"

        wh = Warehouse(str(wh_db))
        run = wh.ingest_path(samples_dir, pii_salt=strong_salt, env="production")
        summary = generate_reports(wh, out_dir)
        ver = wh.verify_integrity()
        wh.close()

        assert ver["ok"] is True, f"Warehouse integrity failed: {ver}"
        assert ver["unmasked_pii_in_fact"] == 0
        assert ver["unmasked_pii_in_products"] == 0
        assert ver["unmasked_pii_in_quarantine"] == 0
        assert ver["unmasked_pii_in_runs"] == 0
        assert ver["unbounded_quarantine_rows"] == 0
        assert run.rows_read == 31
        assert run.rows_loaded == 24
        assert run.rows_duplicate == 2
        assert run.rows_quarantined == 5
        assert run.rows_loaded + run.rows_duplicate + run.rows_quarantined == run.rows_read

        clean_csv = out_dir / "clean_orders.csv"
        clean_bytes = clean_csv.read_bytes()
        clean_rows = list(csv.DictReader(io.StringIO(clean_bytes.decode("utf-8"))))
        assert len(clean_rows) == 24
        expected_total_usd = round(sum(float(r["amount_usd"]) for r in clean_rows), 2)
        expected_cols = len(clean_rows[0].keys())

        # Scan ALL generated outputs + ALL SQLite warehouse tables for EVERY dynamically extracted email token
        all_exports = "\n".join(p.read_text(encoding="utf-8") for p in out_dir.iterdir() if p.is_file())
        conn = sqlite3.connect(wh_db)
        db_chunks: list[str] = []
        for tbl in ("quarantine_rows", "fact_orders", "dim_customers", "dim_products", "etl_runs"):
            for row in conn.execute(f"SELECT * FROM {tbl}").fetchall():  # noqa: S608
                db_chunks.append(" ".join("" if v is None else str(v) for v in row))
        conn.close()
        db_blob = "\n".join(db_chunks)
        for token in sorted(sample_email_tokens):
            assert token not in all_exports, f"Raw sample email token {token!r} leaked into reports"
            assert token not in db_blob, f"Raw sample email token {token!r} leaked into warehouse DB"
        assert strong_salt not in all_exports
        assert strong_salt not in db_blob
        assert "raw_json" not in (out_dir / "quarantine_rows.csv").read_text(encoding="utf-8").splitlines()[0]

        # 2. MarketPulse API in production mode (provider=live default, explicit MockMarketClient for offline check)
        app = create_app(mp_prod_cfg, upstream_client=MockMarketClient())
        auth_headers = {"X-API-Key": strong_api_key}
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://mp.local") as client:
            assert (await client.get("/health")).status_code == 200
            assert (await client.get("/metrics")).status_code == 401
            assert (await client.get("/metrics", headers={"X-API-Key": "wrong"})).status_code == 401
            assert (await client.get("/metrics", headers=auth_headers)).status_code == 200
            assert (await client.get("/docs")).status_code == 404
            assert (
                await client.post("/api/v1/datasets/upload", files={"file": ("clean_orders.csv", clean_bytes, "text/csv")})
            ).status_code == 401

            up = await client.post(
                "/api/v1/datasets/upload",
                headers=auth_headers,
                files={"file": ("clean_orders.csv", clean_bytes, "text/csv")},
            )
            assert up.status_code == 201, up.text
            ds = up.json()
            assert ds["rows_count"] == 24
            assert ds["duplicate_rows"] == 0

            agg_status = await client.post(
                f"/api/v1/datasets/{ds['id']}/aggregate",
                headers=auth_headers,
                json={"group_by": "status", "metric": "amount_usd", "ops": ["count", "sum"]},
            )
            assert agg_status.status_code == 200
            groups = {g["status"]: round(g["sum"], 2) for g in agg_status.json()["groups"]}
            assert groups["paid"] == summary["kpis"]["gross_revenue_usd"]
            assert groups["refunded"] == summary["kpis"]["refunded_usd"]
            assert round(sum(groups.values()), 2) == expected_total_usd

            agg_region = await client.post(
                f"/api/v1/datasets/{ds['id']}/aggregate",
                headers=auth_headers,
                json={"group_by": "region", "metric": "amount_usd", "ops": ["count", "sum"]},
            )
            assert agg_region.status_code == 200
            api_region_total = round(sum(g["sum"] for g in agg_region.json()["groups"]), 2)
            assert api_region_total == expected_total_usd

            bad_up = await client.post(
                "/api/v1/datasets/upload",
                headers=auth_headers,
                files={"file": ("bad.csv", b"\x00\xff\xfe\x00binary", "text/csv")},
            )
            assert bad_up.status_code == 400

            quotes = await client.get("/api/v1/quotes?symbols=EUR,GBP,JPY", headers=auth_headers)
            assert quotes.status_code == 200
            assert len(quotes.json()["quotes"]) == 3

        # 3. Feed clean_orders.csv into Telegram Data Assistant simulator (--check-csv JSON mode)
        proc = await _run_subproc(_sim_cmd("--check-csv", str(clean_csv)), limit_sec=30)
        assert proc.returncode == 0, f"Simulator --check-csv failed: {proc.stderr}\n{proc.stdout}"
        bot_json = json.loads(proc.stdout.strip())
        assert bot_json["ok"] is True, bot_json
        assert bot_json["filename"] == "clean_orders.csv"
        assert bot_json["processed_records"] == 24
        assert bot_json["columns_count"] == expected_cols
        assert bot_json["duplicate_rows"] == 0
        assert bot_json["truncated"] is False
        assert bot_json["error_events"] == 0
        assert bot_json["reply_has_raw_email"] is False
        assert round(bot_json["numeric_sums"]["amount_usd"], 2) == expected_total_usd

        empty_csv = tmp_path / "empty.csv"
        empty_csv.write_bytes(b"")
        bad_proc = await _run_subproc(_sim_cmd("--check-csv", str(empty_csv)), limit_sec=30)
        assert bad_proc.returncode != 0
        bad_json = json.loads(bad_proc.stdout.strip())
        assert bad_json["ok"] is False
        assert bad_json["reply_has_stack"] is False

        print(
            json.dumps(
                {
                    "status": "PASS",
                    "telegram_transport": "mock_simulator (not live Telegram API)",
                    "etl": {
                        "rows_read": run.rows_read,
                        "rows_loaded": run.rows_loaded,
                        "rows_duplicate": run.rows_duplicate,
                        "rows_quarantined": run.rows_quarantined,
                        "gross_paid_usd": summary["kpis"]["gross_revenue_usd"],
                        "refunded_usd": summary["kpis"]["refunded_usd"],
                        "total_all_statuses_usd": expected_total_usd,
                        "sample_email_tokens_checked": len(sample_email_tokens),
                        "sample_email_tokens_leaked": 0,
                    },
                    "marketpulse_api": {
                        "env": "production",
                        "default_provider": mp_prod_cfg.provider,
                        "offline_test_client": "injected MockMarketClient",
                        "auth_enforced": True,
                        "docs_disabled": True,
                        "dataset_rows": ds["rows_count"],
                        "reconciled_paid_usd": groups["paid"],
                        "reconciled_region_total_usd": api_region_total,
                    },
                    "telegram_bot_simulator": {
                        "processed_records": bot_json["processed_records"],
                        "columns_count": bot_json["columns_count"],
                        "reconciled_total_usd": round(bot_json["numeric_sums"]["amount_usd"], 2),
                        "empty_csv_rejected": True,
                    },
                },
                indent=2,
            )
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
