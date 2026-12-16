from __future__ import annotations

from urllib.parse import urlsplit, urlunsplit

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


def _validate_and_sanitize_fx_url(url: str) -> str:
    parsed = urlsplit(url)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise ValueError("FX URL must use http:// or https:// and include a valid host.")
    # Strip credentials, query parameters, and fragments from stored source labels.
    host = parsed.hostname or ""
    if ":" in host:
        host = f"[{host}]"
    netloc = f"{host}:{parsed.port}" if parsed.port else host
    return urlunsplit((parsed.scheme.lower(), netloc, parsed.path, "", ""))


def load_fx_rates(
    *,
    mode: str = "offline",
    fx_url: str | None = None,
    api_key: str | None = None,
    timeout_sec: float = 8.0,
    fallback_to_offline: bool = False,
    transport: httpx.BaseTransport | None = None,
) -> tuple[dict[str, float], str]:
    """Return (units_per_usd_map, source_label).

    When ``mode == "offline"`` and ``fx_url`` is omitted, returns ``OFFLINE_RATES_PER_USD``
    immediately without network access.

    Otherwise fetches rates over HTTP(S) (sending ``X-API-Key`` when ``api_key`` is supplied,
    e.g. for an authenticated MarketPulse API endpoint). Raises ``httpx.HTTPError`` or
    ``ValueError`` on failure unless ``fallback_to_offline=True``, in which case it returns
    ``(OFFLINE_RATES_PER_USD, "offline_fallback")``.
    """
    rates = dict(OFFLINE_RATES_PER_USD)
    if mode == "offline" and not fx_url:
        return rates, "offline"

    url = fx_url or "https://open.er-api.com/v6/latest/USD"
    safe_label_url = _validate_and_sanitize_fx_url(url)

    headers = {"Accept": "application/json", "User-Agent": "LedgerCleanETL/1.0"}
    if api_key:
        headers["X-API-Key"] = api_key.strip()

    try:
        with httpx.Client(timeout=timeout_sec, transport=transport) as client:
            resp = client.get(url, headers=headers)
            resp.raise_for_status()
            payload = resp.json()
    except (httpx.HTTPError, ValueError):
        if fallback_to_offline:
            return rates, "offline_fallback"
        raise

    # Supports both open.er-api.com (`{"rates": {...}}`) and MarketPulse API (`{"quotes": [...]}`)
    if isinstance(payload, dict) and isinstance(payload.get("rates"), dict):
        for k, v in payload["rates"].items():
            if isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0:
                rates[str(k).upper()] = float(v)
        return rates, f"remote:{safe_label_url}"

    if isinstance(payload, dict) and isinstance(payload.get("quotes"), list):
        for item in payload["quotes"]:
            if (
                isinstance(item, dict)
                and isinstance(item.get("symbol"), str)
                and isinstance(item.get("price"), (int, float))
                and not isinstance(item.get("price"), bool)
            ):
                sym = item["symbol"].upper()
                if item["price"] > 0:
                    rates[sym] = float(item["price"])
        return rates, f"marketpulse:{safe_label_url}"

    if fallback_to_offline:
        return rates, "offline_fallback"
    raise ValueError("Unrecognized FX response payload")
