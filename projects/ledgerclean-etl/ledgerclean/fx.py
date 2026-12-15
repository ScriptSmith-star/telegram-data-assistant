from __future__ import annotations

import httpx

# Offline deterministic FX rates (units per 1 USD), matching the companion Telegram bot & MarketPulse API
OFFLINE_RATES_PER_USD: dict[str, float] = {
    "USD": 1.0,
    "EUR": 0.92,
    "GBP": 0.79,
    "JPY": 152.0,
    "CHF": 0.88,
    "CAD": 1.36,
    "AUD": 1.52,
    "TRY": 34.5,
    "AED": 3.6725,
    "IRR": 600_000.0,
}


def load_fx_rates(
    *,
    mode: str = "offline",
    fx_url: str | None = None,
    timeout_sec: float = 8.0,
    transport: httpx.BaseTransport | None = None,
) -> tuple[dict[str, float], str]:
    """Returns (units_per_usd_map, source_label). Falls back safely to offline table if requested."""
    rates = dict(OFFLINE_RATES_PER_USD)
    if mode == "offline" and not fx_url:
        return rates, "offline"

    url = fx_url or "https://open.er-api.com/v6/latest/USD"
    with httpx.Client(timeout=timeout_sec, transport=transport) as client:
        resp = client.get(url, headers={"Accept": "application/json", "User-Agent": "LedgerCleanETL/1.0"})
        resp.raise_for_status()
        payload = resp.json()

    # Supports both open.er-api.com (`{"rates": {...}}`) and MarketPulse API (`{"quotes": [...]}`)
    if isinstance(payload, dict) and isinstance(payload.get("rates"), dict):
        for k, v in payload["rates"].items():
            if isinstance(v, (int, float)) and v > 0:
                rates[str(k).upper()] = float(v)
        return rates, f"remote:{url}"

    if isinstance(payload, dict) and isinstance(payload.get("quotes"), list):
        for item in payload["quotes"]:
            if isinstance(item, dict) and isinstance(item.get("symbol"), str) and isinstance(item.get("price"), (int, float)):
                sym = item["symbol"].upper()
                if item["price"] > 0:
                    rates[sym] = float(item["price"])
        return rates, f"marketpulse:{url}"

    raise ValueError("Unrecognized FX response payload")
