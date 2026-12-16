from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from marketpulse.assets import convert_via_usd, get_asset
from marketpulse.db import Database
from marketpulse.market_client import (
    BaseMarketClient,
    LiveMarketClient,
    MockMarketClient,
    ProviderError,
    Quote,
    ResilientMarketClient,
)


class _FlakyClient(BaseMarketClient):
    name = "flaky"
    is_demo = False

    def __init__(self, plan: list[Exception | dict[str, float]]) -> None:
        self.plan = list(plan)
        self.calls = 0

    async def fetch_quotes(self, symbols: list[str]) -> dict[str, Quote]:
        self.calls += 1
        step = self.plan.pop(0) if self.plan else ProviderError("exhausted", retryable=True)
        if isinstance(step, Exception):
            raise step
        return {
            s: Quote(s, step[s], "USD", 1.5, None, "live", 1_700_000_000_000)
            for s in symbols
            if s in step
        }

    async def fetch_history(self, symbol: str, window_hours: int) -> list[tuple[int, float]]:
        return []


def test_cross_rate_conversion() -> None:
    btc = get_asset("BTC")
    eur = get_asset("EUR")
    assert btc and eur
    assert round(convert_via_usd(0.5, btc, 65_000.0, eur, 0.92), 2) == 29_900.0
    assert round(convert_via_usd(92.0, eur, 0.92, btc, 65_000.0) * 65_000.0, 2) == 100.0


async def test_mock_provider_deterministic_and_labeled() -> None:
    now = 1_700_000_000_000
    c1 = MockMarketClient(clock_ms=lambda: now)
    c2 = MockMarketClient(clock_ms=lambda: now)
    q1 = await c1.fetch_quotes(["BTC", "EUR", "USD"])
    q2 = await c2.fetch_quotes(["BTC", "EUR", "USD"])
    assert q1["BTC"].price == q2["BTC"].price
    assert q1["BTC"].is_demo is True
    assert q1["BTC"].source == "demo"
    assert q1["USD"].price == 1.0


async def test_resilient_retries_and_caches() -> None:
    now = [1_700_000_000_000]
    sleeps: list[float] = []

    async def fake_sleep(sec: float) -> None:
        sleeps.append(sec)

    db = Database(":memory:")
    db.migrate()
    flaky = _FlakyClient(
        [
            ProviderError("rate limited", retryable=True, retry_after_ms=100),
            {"BTC": 66_000.0},
        ]
    )
    res = ResilientMarketClient(flaky, db, clock_ms=lambda: now[0], sleep_fn=fake_sleep)
    q1 = await res.get_quotes(["BTC"])
    assert q1["BTC"].price == 66_000.0
    assert flaky.calls == 2
    assert sleeps == [0.1]

    # Cached within TTL
    q2 = await res.get_quotes(["BTC"])
    assert q2["BTC"].price == 66_000.0
    assert flaky.calls == 2
    assert res.status()["cache_hit_rate"] == 0.5
    db.close()


async def test_resilient_circuit_breaker_and_stale_fallback() -> None:
    now = [1_700_000_000_000]

    async def no_sleep(_: float) -> None:
        return None

    db = Database(":memory:")
    db.migrate()
    mock = MockMarketClient(clock_ms=lambda: now[0])
    mock.set_override("BTC", 65_000.0)
    res = ResilientMarketClient(mock, db, clock_ms=lambda: now[0], sleep_fn=no_sleep)
    await res.get_quotes(["BTC"])

    # Trigger 5 consecutive failures after cache expires -> opens circuit, returns stale
    mock.set_fail_mode(True)
    for _ in range(5):
        now[0] += 40_000
        q = await res.get_quotes(["BTC"])
        assert q["BTC"].is_stale is True
        assert q["BTC"].source == "cached_stale"

    assert res.circuit_state() == "open"

    # Cooldown passes -> half_open -> succeeds -> closed
    now[0] += 61_000
    assert res.circuit_state() == "half_open"
    mock.set_fail_mode(False)
    mock.set_override("BTC", 70_000.0)
    q_ok = await res.get_quotes(["BTC"], force_refresh=True)
    assert q_ok["BTC"].price == 70_000.0
    assert q_ok["BTC"].is_stale is False
    assert res.circuit_state() == "closed"
    db.close()


async def test_resilient_raises_when_no_stale_snapshot() -> None:
    async def no_sleep(_: float) -> None:
        return None

    db = Database(":memory:")
    db.migrate()
    mock = MockMarketClient()
    mock.set_fail_mode(True)
    res = ResilientMarketClient(mock, db, sleep_fn=no_sleep)
    with pytest.raises(ProviderError):
        await res.get_quotes(["ADA"])
    db.close()


async def test_live_client_parses_coingecko_and_fx() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if "coingecko.com" in str(request.url):
            body: dict[str, Any] = {"bitcoin": {"usd": 71_234.5, "usd_24h_change": 2.345}}
            return httpx.Response(200, content=json.dumps(body).encode(), headers={"content-type": "application/json"})
        if "open.er-api.com" in str(request.url):
            return httpx.Response(200, json={"rates": {"EUR": 0.91}})
        return httpx.Response(404)

    client = LiveMarketClient(transport=httpx.MockTransport(handler))
    quotes = await client.fetch_quotes(["BTC", "EUR", "USD"])
    assert quotes["BTC"].price == 71_234.5
    assert quotes["BTC"].change_24h_pct == 2.35
    assert quotes["BTC"].is_demo is False
    assert quotes["EUR"].price == 0.91
    assert quotes["USD"].price == 1.0


async def test_live_client_handles_429_retry_after() -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(429, headers={"retry-after": "12"})

    client = LiveMarketClient(transport=httpx.MockTransport(handler))
    with pytest.raises(ProviderError) as exc:
        await client.fetch_quotes(["BTC"])
    assert exc.value.retryable is True
    assert exc.value.retry_after_ms == 12_000


def test_secret_redaction_in_logs() -> None:
    from marketpulse.logging_utils import redact_secrets

    raw = "Failed call with api_key=mySuperSecret12345 and token=123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi"
    redacted = redact_secrets(raw)
    assert "mySuperSecret12345" not in redacted
    assert "123456789:ABC" not in redacted
    assert "[REDACTED]" in redacted
