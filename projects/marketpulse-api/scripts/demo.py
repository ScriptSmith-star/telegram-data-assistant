"""Self-contained offline demo exercising MarketPulse API end-to-end via ASGI (no open port required)."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from marketpulse.app import create_app  # noqa: E402
from marketpulse.config import Settings  # noqa: E402


async def run_demo() -> dict[str, object]:
    app = create_app(Settings(database_path=":memory:", provider="mock", api_key=""))
    transport = httpx.ASGITransport(app=app)
    sample_csv = ROOT.parent.parent / "samples" / "sales.csv"

    results: dict[str, object] = {}
    async with httpx.AsyncClient(transport=transport, base_url="http://marketpulse.local") as client:
        health = (await client.get("/health")).json()
        quotes = (await client.get("/api/v1/quotes?symbols=BTC,ETH,EUR")).json()
        conv = (await client.post("/api/v1/convert", json={"amount": 0.5, "from": "BTC", "to": "EUR"})).json()
        analytics = (await client.get("/api/v1/analytics/BTC?window=7d")).json()
        corr = (await client.get("/api/v1/analytics/correlation?symbols=BTC,ETH,SOL&window=7d")).json()

        csv_bytes = sample_csv.read_bytes() if sample_csv.exists() else b"region,amount\nEMEA,100\nNA,250\n"
        uploaded = (
            await client.post("/api/v1/datasets/upload", files={"file": ("sales.csv", csv_bytes, "text/csv")})
        ).json()
        ds_id = uploaded["id"]
        agg = (
            await client.post(
                f"/api/v1/datasets/{ds_id}/aggregate",
                json={"group_by": "region", "metric": "amount", "ops": ["count", "sum", "mean"]},
            )
        ).json()
        bad = (await client.get("/api/v1/quotes?symbols=NOTACOIN")).json()

        results = {
            "health": health,
            "quotes": quotes,
            "convert": conv,
            "analytics_btc_7d": analytics,
            "correlation_7d": corr,
            "dataset_summary": {
                "id": ds_id,
                "rows_count": uploaded["rows_count"],
                "columns_count": uploaded["columns_count"],
                "duplicate_rows": uploaded["duplicate_rows"],
                "insights": uploaded["insights"],
            },
            "aggregate": agg,
            "error_sample": bad,
        }
    return results


if __name__ == "__main__":
    data = asyncio.run(run_demo())
    print(json.dumps(data, indent=2))
