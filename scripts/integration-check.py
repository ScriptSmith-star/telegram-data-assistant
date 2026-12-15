#!/usr/bin/env python3
"""Cross-project integration check: LedgerClean ETL -> MarketPulse API -> Telegram Data Assistant."""

from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "projects" / "ledgerclean-etl"))
sys.path.insert(0, str(ROOT / "projects" / "marketpulse-api"))

import httpx  # noqa: E402
from ledgerclean.report import generate_reports  # noqa: E402
from ledgerclean.warehouse import Warehouse  # noqa: E402
from marketpulse.app import create_app  # noqa: E402
from marketpulse.config import Settings  # noqa: E402


async def main() -> int:
    with tempfile.TemporaryDirectory(prefix="portfolio-int-") as tmp:
        tmp_path = Path(tmp)
        wh_db = tmp_path / "warehouse.db"
        out_dir = tmp_path / "out"

        # 1. LedgerClean ETL ingests 3 messy multi-currency files & generates clean_orders.csv
        wh = Warehouse(str(wh_db))
        run = wh.ingest_path(ROOT / "projects" / "ledgerclean-etl" / "samples", pii_salt="integration-salt")
        summary = generate_reports(wh, out_dir)
        ver = wh.verify_integrity()
        wh.close()

        assert ver["ok"] is True, "Warehouse integrity failed"
        assert run.rows_loaded == 24
        clean_csv = out_dir / "clean_orders.csv"
        clean_bytes = clean_csv.read_bytes()
        assert b"sara.muller@nordic.example" not in clean_bytes, "Raw PII leaked into clean_orders.csv"

        # 2. MarketPulse API uploads clean_orders.csv, profiles it, and reconciles revenue totals
        app = create_app(Settings(database_path=str(tmp_path / "mp.db"), provider="mock"))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://mp.local") as client:
            up = await client.post("/api/v1/datasets/upload", files={"file": ("clean_orders.csv", clean_bytes, "text/csv")})
            assert up.status_code == 201, up.text
            ds = up.json()
            assert ds["rows_count"] == 24
            assert ds["duplicate_rows"] == 0

            agg = await client.post(
                f"/api/v1/datasets/{ds['id']}/aggregate",
                json={"group_by": "status", "metric": "amount_usd", "ops": ["count", "sum"]},
            )
            assert agg.status_code == 200
            groups = {g["status"]: g["sum"] for g in agg.json()["groups"]}
            assert round(groups["paid"], 2) == summary["kpis"]["gross_revenue_usd"]
            assert round(groups["refunded"], 2) == summary["kpis"]["refunded_usd"]

            # Also pull MarketPulse FX quotes & confirm LedgerClean-compatible schema
            quotes = await client.get("/api/v1/quotes?symbols=EUR,GBP,JPY")
            assert quotes.status_code == 200
            q_body = quotes.json()
            assert len(q_body["quotes"]) == 3

        # 3. Feed clean_orders.csv into Project 1 (Telegram Data Assistant offline simulator)
        dist_sim = ROOT / "dist" / "simulate.js"
        cmd = ["node", str(dist_sim)] if dist_sim.exists() else ["npx", "tsx", "src/simulate.ts"]
        proc = subprocess.run(
            cmd,
            cwd=str(ROOT),
            input=f"/file {clean_csv}\n/quit\n",
            text=True,
            capture_output=True,
            timeout=30,
            check=False,
        )
        assert proc.returncode == 0, f"Simulator failed: {proc.stderr}\n{proc.stdout}"
        assert "clean_orders.csv" in proc.stdout, f"Upload not echoed: {proc.stdout}"
        assert "24" in proc.stdout, f"Row count missing from bot output: {proc.stdout}"

        print(
            json.dumps(
                {
                    "status": "PASS",
                    "etl_loaded": run.rows_loaded,
                    "etl_gross_usd": summary["kpis"]["gross_revenue_usd"],
                    "api_reconciled_paid_usd": round(groups["paid"], 2),
                    "api_dataset_rows": ds["rows_count"],
                    "api_dataset_duplicates": ds["duplicate_rows"],
                    "bot_simulator_upload": "ok",
                },
                indent=2,
            )
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
