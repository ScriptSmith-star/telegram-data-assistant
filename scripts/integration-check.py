#!/usr/bin/env python3
"""Cross-module integration check: LedgerClean ETL -> MarketPulse API -> Telegram Data Assistant.

IMPORTANT: Project 1 is exercised via its offline MockTelegramTransport simulator
(`--check-csv` structured JSON mode), NOT against the live Telegram Bot API.
"""

from __future__ import annotations

import asyncio
import csv
import io
import json
import os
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
from ledgerclean.report import generate_reports
from ledgerclean.warehouse import Warehouse
from marketpulse.app import create_app
from marketpulse.config import Settings


def _sim_cmd(*args: str) -> list[str]:
    dist_sim = ROOT / "dist" / "simulate.js"
    base = ["node", str(dist_sim)] if dist_sim.exists() else ["npx", "tsx", "src/simulate.ts"]
    return [*base, *args]


async def main() -> int:
    with tempfile.TemporaryDirectory(prefix="portfolio-int-") as tmp:
        tmp_path = Path(tmp)
        wh_db = tmp_path / "warehouse.db"
        out_dir = tmp_path / "out"
        samples_dir = ROOT / "projects" / "ledgerclean-etl" / "samples"
        strong_salt = secrets.token_hex(32)
        strong_api_key = secrets.token_urlsafe(36)

        # 0. Fail-closed checks in production mode
        assert lc_main(["ingest", "--input", str(samples_dir), "--db", str(wh_db), "--env", "production"]) == 2

        dist_main = ROOT / "dist" / "main.js"
        if dist_main.exists():
            prod_env = {**os.environ, "NODE_ENV": "production"}
            prod_env.pop("BOT_TOKEN", None)
            prod_env.pop("OWNER_TELEGRAM_ID", None)
            prod_proc = subprocess.run(
                ["node", str(dist_main)],
                cwd=str(ROOT),
                env=prod_env,
                text=True,
                capture_output=True,
                timeout=15,
                check=False,
            )
            assert prod_proc.returncode != 0, "Bot must exit non-zero in production without BOT_TOKEN"

        # 1. LedgerClean ETL ingests 3 messy multi-currency files & generates reports (production env + strong salt)
        wh = Warehouse(str(wh_db))
        run = wh.ingest_path(samples_dir, pii_salt=strong_salt, env="production")
        summary = generate_reports(wh, out_dir)
        ver = wh.verify_integrity()
        wh.close()

        assert ver["ok"] is True, f"Warehouse integrity failed: {ver}"
        assert ver["unmasked_pii_in_fact"] == 0
        assert ver["unmasked_pii_in_quarantine"] == 0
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

        # Scan all generated outputs + SQLite quarantine for known raw emails from samples
        all_exports = "\n".join(p.read_text(encoding="utf-8") for p in out_dir.iterdir() if p.is_file())
        conn = sqlite3.connect(wh_db)
        q_blob = "\n".join(str(r) for r in conn.execute("SELECT reason_detail, raw_json FROM quarantine_rows").fetchall())
        conn.close()
        for raw_email in ("sara.muller@nordic.example", "not-an-email"):
            assert raw_email not in all_exports, f"Raw PII {raw_email!r} leaked into reports"
            assert raw_email not in q_blob, f"Raw PII {raw_email!r} leaked into quarantine_rows"
        assert "raw_json" not in (out_dir / "quarantine_rows.csv").read_text(encoding="utf-8").splitlines()[0]

        # 2. MarketPulse API in production mode with mandatory strong API_KEY
        app = create_app(
            Settings(
                app_env="production",
                database_path=str(tmp_path / "mp.db"),
                provider="mock",
                api_key=strong_api_key,
            )
        )
        auth_headers = {"X-API-Key": strong_api_key}
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://mp.local") as client:
            # Verify auth gate before upload
            assert (await client.get("/health")).status_code == 200
            assert (await client.get("/metrics")).status_code == 401
            assert (await client.get("/metrics", headers={"X-API-Key": "wrong"})).status_code == 401
            assert (await client.get("/metrics", headers=auth_headers)).status_code == 200
            assert (await client.get("/docs")).status_code == 404
            assert (
                await client.post("/api/v1/datasets/upload", files={"file": ("clean_orders.csv", clean_bytes, "text/csv")})
            ).status_code == 401

            # Upload with valid API key & reconcile exact totals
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

            # Reject corrupt/binary upload cleanly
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
        proc = subprocess.run(
            _sim_cmd("--check-csv", str(clean_csv)),
            cwd=str(ROOT),
            text=True,
            capture_output=True,
            timeout=30,
            check=False,
        )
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

        # Negative test: empty CSV rejected cleanly without stack trace
        empty_csv = tmp_path / "empty.csv"
        empty_csv.write_bytes(b"")
        bad_proc = subprocess.run(
            _sim_cmd("--check-csv", str(empty_csv)),
            cwd=str(ROOT),
            text=True,
            capture_output=True,
            timeout=30,
            check=False,
        )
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
                    },
                    "marketpulse_api": {
                        "env": "production",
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
