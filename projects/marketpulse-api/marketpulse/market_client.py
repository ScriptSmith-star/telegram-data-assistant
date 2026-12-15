from __future__ import annotations

import asyncio
import hashlib
import math
import time
from abc import ABC, abstractmethod
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Literal

import httpx

from marketpulse.assets import ASSETS, get_asset
from marketpulse.db import Database, SnapshotRecord

FIVE_MIN_MS = 5 * 60 * 1000
DAY_MS = 24 * 60 * 60 * 1000
HOUR_MS = 60 * 60 * 1000
CACHE_TTL_MS = 30_000
CB_THRESHOLD = 5
CB_COOLDOWN_MS = 60_000
MAX_RETRIES = 2
BASE_BACKOFF_MS = 250
MAX_RETRY_AFTER_MS = 30_000

CircuitState = Literal["closed", "open", "half_open"]
QuoteSource = Literal["live", "demo", "cached_stale"]


@dataclass(frozen=True)
class Quote:
    symbol: str
    price: float
    quote: str
    change_24h_pct: float | None
    change_7d_pct: float | None
    source: QuoteSource
    fetched_at_ms: int
    is_stale: bool = False
    is_demo: bool = False


class ProviderError(Exception):
    def __init__(
        self,
        message: str,
        *,
        retryable: bool = True,
        retry_after_ms: int | None = None,
    ) -> None:
        super().__init__(message)
        self.retryable = retryable
        self.retry_after_ms = retry_after_ms


class BaseMarketClient(ABC):
    name: str
    is_demo: bool

    @abstractmethod
    async def fetch_quotes(self, symbols: list[str]) -> dict[str, Quote]: ...

    @abstractmethod
    async def fetch_history(self, symbol: str, window_hours: int) -> list[tuple[int, float]]: ...


def _deterministic_noise(seed: str) -> float:
    digest = hashlib.sha256(seed.encode("utf-8")).digest()
    val = int.from_bytes(digest[:4], "big")
    return (val / 0xFFFFFFFF) * 2.0 - 1.0


class MockMarketClient(BaseMarketClient):
    name = "mock"
    is_demo = True

    def __init__(self, clock_ms: Callable[[], int] | None = None) -> None:
        self._clock_ms = clock_ms or (lambda: int(time.time() * 1000))
        self._overrides: dict[str, float] = {}
        self._fail_mode = False

    def set_override(self, symbol: str, price: float) -> None:
        self._overrides[symbol.upper()] = price

    def clear_overrides(self) -> None:
        self._overrides.clear()

    def set_fail_mode(self, enabled: bool) -> None:
        self._fail_mode = enabled

    def price_at(self, symbol: str, ts_ms: int) -> float:
        sym = symbol.upper()
        asset = get_asset(sym)
        if asset is None:
            raise ProviderError(f"Unknown symbol: {symbol}", retryable=False)
        if sym == "USD":
            return 1.0
        bucket = ts_ms // FIVE_MIN_MS
        phase = sum(ord(ch) for ch in sym) * 0.37
        amp = 0.045 if asset.kind == "crypto" else 0.008
        wave1 = math.sin(bucket / 48.0 + phase) * amp
        wave2 = math.sin(bucket / 288.0 + phase * 1.7) * (amp * 0.7)
        jitter = _deterministic_noise(f"{sym}:{bucket}") * (amp * 0.25)
        raw = asset.base_price * (1.0 + wave1 + wave2 + jitter)
        if asset.base_price >= 100:
            return round(raw, 2)
        if asset.base_price >= 1:
            return round(raw, 4)
        return round(raw, 6)

    async def fetch_quotes(self, symbols: list[str]) -> dict[str, Quote]:
        if self._fail_mode:
            raise ProviderError("Simulated upstream outage", retryable=True)
        now = self._clock_ms()
        out: dict[str, Quote] = {}
        for raw_sym in symbols:
            sym = raw_sym.upper()
            asset = get_asset(sym)
            if asset is None:
                continue
            price = self._overrides.get(sym, self.price_at(sym, now))
            prev_24h = self.price_at(sym, now - DAY_MS)
            prev_7d = self.price_at(sym, now - 7 * DAY_MS)
            c24 = None if sym == "USD" else round(((price - prev_24h) / prev_24h) * 100.0, 2)
            c7d = None if sym == "USD" else round(((price - prev_7d) / prev_7d) * 100.0, 2)
            out[sym] = Quote(
                symbol=sym,
                price=price,
                quote="USD",
                change_24h_pct=c24,
                change_7d_pct=c7d,
                source="demo",
                fetched_at_ms=now,
                is_stale=False,
                is_demo=True,
            )
        return out

    async def fetch_history(self, symbol: str, window_hours: int) -> list[tuple[int, float]]:
        if self._fail_mode:
            raise ProviderError("Simulated upstream outage", retryable=True)
        sym = symbol.upper()
        now = self._clock_ms()
        step_ms = HOUR_MS if window_hours <= 48 else 4 * HOUR_MS
        points = max(2, (window_hours * HOUR_MS) // step_ms)
        start = now - points * step_ms
        return [(start + i * step_ms, self.price_at(sym, start + i * step_ms)) for i in range(points + 1)]


def _parse_retry_after(header_value: str | None) -> int | None:
    if not header_value:
        return None
    try:
        secs = float(header_value.strip())
    except ValueError:
        return None
    if not math.isfinite(secs) or secs <= 0:
        return None
    return min(MAX_RETRY_AFTER_MS, int(secs * 1000))


class LiveMarketClient(BaseMarketClient):
    name = "live"
    is_demo = False

    def __init__(
        self,
        *,
        clock_ms: Callable[[], int] | None = None,
        timeout_sec: float = 8.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._clock_ms = clock_ms or (lambda: int(time.time() * 1000))
        self._timeout_sec = timeout_sec
        self._transport = transport

    async def _get_json(self, url: str) -> Any:
        async with httpx.AsyncClient(timeout=self._timeout_sec, transport=self._transport) as client:
            try:
                resp = await client.get(url, headers={"Accept": "application/json", "User-Agent": "MarketPulseAPI/1.0"})
            except httpx.TimeoutException as exc:
                raise ProviderError("Upstream request timed out", retryable=True) from exc
            except httpx.HTTPError as exc:
                raise ProviderError(f"Upstream network error: {exc}", retryable=True) from exc

        if resp.status_code == 429:
            raise ProviderError(
                "Upstream rate limited (429)",
                retryable=True,
                retry_after_ms=_parse_retry_after(resp.headers.get("retry-after")),
            )
        if resp.status_code >= 500:
            raise ProviderError(f"Upstream HTTP {resp.status_code}", retryable=True)
        if resp.status_code >= 400:
            raise ProviderError(f"Upstream HTTP {resp.status_code}", retryable=False)
        try:
            return resp.json()
        except ValueError as exc:
            raise ProviderError("Invalid JSON from upstream", retryable=False) from exc

    async def fetch_quotes(self, symbols: list[str]) -> dict[str, Quote]:
        now = self._clock_ms()
        out: dict[str, Quote] = {}
        crypto_syms = [s.upper() for s in symbols if (a := get_asset(s)) and a.kind == "crypto" and a.coingecko_id]
        fiat_syms = [s.upper() for s in symbols if (a := get_asset(s)) and a.kind == "fiat"]

        if "USD" in fiat_syms:
            out["USD"] = Quote("USD", 1.0, "USD", None, None, "live", now, is_demo=False)

        if crypto_syms:
            ids = ",".join(
                a.coingecko_id for s in dict.fromkeys(crypto_syms) if (a := get_asset(s)) and a.coingecko_id
            )
            url = f"https://api.coingecko.com/api/v3/simple/price?ids={ids}&vs_currencies=usd&include_24hr_change=true"
            payload = await self._get_json(url)
            if not isinstance(payload, dict):
                raise ProviderError("Unexpected CoinGecko payload", retryable=False)
            for sym in crypto_syms:
                asset = get_asset(sym)
                if asset is None or not asset.coingecko_id:
                    continue
                entry = payload.get(asset.coingecko_id)
                if isinstance(entry, dict) and isinstance(entry.get("usd"), (int, float)):
                    price = float(entry["usd"])
                    raw_c24 = entry.get("usd_24h_change")
                    c24 = round(float(raw_c24), 2) if isinstance(raw_c24, (int, float)) else None
                    out[sym] = Quote(sym, price, "USD", c24, None, "live", now, is_demo=False)

        non_usd_fiat = [s for s in fiat_syms if s != "USD"]
        if non_usd_fiat:
            payload = await self._get_json("https://open.er-api.com/v6/latest/USD")
            rates = payload.get("rates") if isinstance(payload, dict) else None
            if not isinstance(rates, dict):
                raise ProviderError("Unexpected FX payload", retryable=False)
            for sym in non_usd_fiat:
                val = rates.get(sym)
                if isinstance(val, (int, float)) and val > 0:
                    out[sym] = Quote(sym, float(val), "USD", None, None, "live", now, is_demo=False)

        return out

    async def fetch_history(self, symbol: str, window_hours: int) -> list[tuple[int, float]]:
        sym = symbol.upper()
        asset = get_asset(sym)
        if asset is None:
            raise ProviderError(f"Unknown symbol: {symbol}", retryable=False)
        if asset.kind != "crypto" or not asset.coingecko_id:
            return []
        days = 1 if window_hours <= 24 else max(2, math.ceil(window_hours / 24))
        url = f"https://api.coingecko.com/api/v3/coins/{asset.coingecko_id}/market_chart?vs_currency=usd&days={days}"
        payload = await self._get_json(url)
        prices = payload.get("prices") if isinstance(payload, dict) else None
        if not isinstance(prices, list):
            return []
        points: list[tuple[int, float]] = []
        for item in prices:
            if isinstance(item, list) and len(item) >= 2 and isinstance(item[0], (int, float)) and isinstance(item[1], (int, float)):
                points.append((int(item[0]), float(item[1])))
        return points


@dataclass
class _CacheEntry:
    quote: Quote
    expires_at_ms: int


class ResilientMarketClient:
    def __init__(
        self,
        upstream: BaseMarketClient,
        db: Database,
        *,
        clock_ms: Callable[[], int] | None = None,
        sleep_fn: Callable[[float], Awaitable[None]] | None = None,
        cache_ttl_ms: int = CACHE_TTL_MS,
    ) -> None:
        self.upstream = upstream
        self.db = db
        self._clock_ms = clock_ms or (lambda: int(time.time() * 1000))
        self._sleep = sleep_fn or asyncio.sleep
        self._cache_ttl_ms = cache_ttl_ms

        self._cache: dict[str, _CacheEntry] = {}
        self._inflight: dict[str, asyncio.Task[dict[str, Quote]]] = {}
        self._state: CircuitState = "closed"
        self._consecutive_failures = 0
        self._opened_at_ms: int | None = None
        self._outcomes: list[tuple[int, bool]] = []
        self._cache_hits = 0
        self._cache_misses = 0

    def _prune_outcomes(self, now: int) -> None:
        cutoff = now - HOUR_MS
        self._outcomes = [(ts, ok) for ts, ok in self._outcomes if ts >= cutoff]

    def _record_success(self, now: int) -> None:
        self._consecutive_failures = 0
        self._state = "closed"
        self._opened_at_ms = None
        self._outcomes.append((now, True))
        self._prune_outcomes(now)

    def _record_failure(self, now: int) -> None:
        self._consecutive_failures += 1
        self._outcomes.append((now, False))
        self._prune_outcomes(now)
        if self._state == "half_open" or self._consecutive_failures >= CB_THRESHOLD:
            self._state = "open"
            self._opened_at_ms = now

    def circuit_state(self) -> CircuitState:
        now = self._clock_ms()
        if self._state == "open" and self._opened_at_ms is not None and now - self._opened_at_ms >= CB_COOLDOWN_MS:
            return "half_open"
        return self._state

    def status(self) -> dict[str, Any]:
        now = self._clock_ms()
        self._prune_outcomes(now)
        total = len(self._outcomes)
        errors = sum(1 for _, ok in self._outcomes if not ok)
        cache_total = self._cache_hits + self._cache_misses
        return {
            "provider": self.upstream.name,
            "is_demo": self.upstream.is_demo,
            "circuit_state": self.circuit_state(),
            "consecutive_failures": self._consecutive_failures,
            "error_rate_1h": round(errors / total, 4) if total else 0.0,
            "calls_1h": total,
            "cache_hit_rate": round(self._cache_hits / cache_total, 4) if cache_total else 0.0,
        }

    def clear_cache(self) -> None:
        self._cache.clear()

    async def _call_with_retry(self, symbols: list[str]) -> dict[str, Quote]:
        last_exc: Exception | None = None
        for attempt in range(MAX_RETRIES + 1):
            try:
                return await self.upstream.fetch_quotes(symbols)
            except ProviderError as exc:
                last_exc = exc
                if not exc.retryable or attempt >= MAX_RETRIES:
                    raise
                delay_ms = exc.retry_after_ms or int(BASE_BACKOFF_MS * (2**attempt))
                await self._sleep(delay_ms / 1000.0)
            except Exception as exc:
                last_exc = exc
                if attempt >= MAX_RETRIES:
                    raise
                await self._sleep((BASE_BACKOFF_MS * (2**attempt)) / 1000.0)
        assert last_exc is not None
        raise last_exc

    def _stale_fallback(self, symbols: list[str]) -> dict[str, Quote]:
        out: dict[str, Quote] = {}
        for sym in symbols:
            cached = self._cache.get(sym)
            if cached is not None:
                q = cached.quote
                out[sym] = Quote(
                    q.symbol, q.price, q.quote, q.change_24h_pct, q.change_7d_pct,
                    "cached_stale", q.fetched_at_ms, is_stale=True, is_demo=q.is_demo,
                )
                continue
            snap = self.db.get_latest_snapshot(sym)
            if snap is not None:
                out[sym] = Quote(
                    snap.symbol, snap.price, snap.quote, None, None,
                    "cached_stale", snap.ts_ms, is_stale=True, is_demo=snap.source == "demo",
                )
        return out

    async def get_quotes(self, symbols: list[str], *, force_refresh: bool = False) -> dict[str, Quote]:
        now = self._clock_ms()
        unique = list(dict.fromkeys(s.upper() for s in symbols if get_asset(s) is not None))
        result: dict[str, Quote] = {}
        missing: list[str] = []

        for sym in unique:
            entry = self._cache.get(sym)
            if not force_refresh and entry is not None and entry.expires_at_ms > now:
                result[sym] = entry.quote
                self._cache_hits += 1
            else:
                missing.append(sym)
                self._cache_misses += 1

        if not missing:
            return result

        state = self.circuit_state()
        if state == "open":
            stale = self._stale_fallback(missing)
            if stale:
                result.update(stale)
                return result
            raise ProviderError("Market provider circuit breaker is open", retryable=True)
        if state == "half_open":
            self._state = "half_open"

        key = ",".join(sorted(missing))
        task = self._inflight.get(key)
        if task is None:
            task = asyncio.create_task(self._call_with_retry(missing))
            self._inflight[key] = task

        try:
            fetched = await task
        except Exception as exc:
            self._record_failure(self._clock_ms())
            stale = self._stale_fallback(missing)
            if stale:
                result.update(stale)
                return result
            raise ProviderError(f"Market provider unavailable: {exc}", retryable=True) from exc
        finally:
            if self._inflight.get(key) is task:
                self._inflight.pop(key, None)

        done_now = self._clock_ms()
        self._record_success(done_now)
        snapshots: list[SnapshotRecord] = []
        for sym, quote in fetched.items():
            self._cache[sym] = _CacheEntry(quote=quote, expires_at_ms=done_now + self._cache_ttl_ms)
            result[sym] = quote
            snapshots.append(SnapshotRecord(sym, quote.price, quote.quote, quote.source, quote.fetched_at_ms))
        if snapshots:
            self.db.insert_snapshots(snapshots)
        return result

    async def get_history(self, symbol: str, window_hours: int) -> list[tuple[int, float]]:
        sym = symbol.upper()
        now = self._clock_ms()
        since = now - window_hours * HOUR_MS
        stored = [(s.ts_ms, s.price) for s in self.db.list_snapshots_since(sym, since)]
        if len(stored) >= 5:
            return stored
        try:
            points = await self.upstream.fetch_history(sym, window_hours)
            return points if points else stored
        except Exception:
            return stored

    def supported_symbols(self) -> list[str]:
        return [a.symbol for a in ASSETS]
