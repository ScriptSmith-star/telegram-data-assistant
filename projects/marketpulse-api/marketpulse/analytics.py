from __future__ import annotations

import math
import statistics
from typing import Any, Literal

TrendLabel = Literal["bullish", "bearish", "neutral"]


def compute_series_analytics(
    symbol: str,
    points: list[tuple[int, float]],
    window: str,
) -> dict[str, Any]:
    ordered = sorted(points, key=lambda p: p[0])
    prices = [p for _, p in ordered]
    if not prices:
        return {
            "symbol": symbol,
            "window": window,
            "count": 0,
            "min": None,
            "max": None,
            "first": None,
            "last": None,
            "return_pct": None,
            "mean": None,
            "median": None,
            "std_dev": None,
            "volatility_pct": None,
            "max_drawdown_pct": None,
            "sma_5": None,
            "ema_5": None,
            "trend": "neutral",
        }

    first = prices[0]
    last = prices[-1]
    return_pct = ((last - first) / first) * 100.0 if first > 0 else 0.0
    mean_val = statistics.fmean(prices)
    median_val = statistics.median(prices)
    std_val = statistics.stdev(prices) if len(prices) > 1 else 0.0

    # Simple period-to-period returns for volatility
    returns: list[float] = []
    for prev, curr in zip(prices, prices[1:], strict=False):
        if prev > 0:
            returns.append((curr - prev) / prev)
    volatility_pct = (statistics.stdev(returns) * 100.0) if len(returns) > 1 else 0.0

    # Max drawdown
    peak = prices[0]
    max_dd = 0.0
    for price in prices:
        if price > peak:
            peak = price
        elif peak > 0:
            dd = (peak - price) / peak
            if dd > max_dd:
                max_dd = dd

    # SMA-5 & EMA-5
    sma_5 = statistics.fmean(prices[-5:])
    alpha = 2.0 / (5 + 1)
    ema_5 = prices[0]
    for price in prices[1:]:
        ema_5 = alpha * price + (1.0 - alpha) * ema_5

    trend: TrendLabel = "neutral"
    if return_pct >= 1.0 and last >= sma_5:
        trend = "bullish"
    elif return_pct <= -1.0 and last <= sma_5:
        trend = "bearish"

    def r(v: float) -> float:
        return round(v, 6)

    return {
        "symbol": symbol,
        "window": window,
        "count": len(prices),
        "min": r(min(prices)),
        "max": r(max(prices)),
        "first": r(first),
        "last": r(last),
        "return_pct": round(return_pct, 4),
        "mean": r(mean_val),
        "median": r(median_val),
        "std_dev": r(std_val),
        "volatility_pct": round(volatility_pct, 4),
        "max_drawdown_pct": round(max_dd * 100.0, 4),
        "sma_5": r(sma_5),
        "ema_5": r(ema_5),
        "trend": trend,
    }


def _pearson(xs: list[float], ys: list[float]) -> float | None:
    n = len(xs)
    if n < 2 or n != len(ys):
        return None
    mx = statistics.fmean(xs)
    my = statistics.fmean(ys)
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys, strict=True))
    dx = math.sqrt(sum((x - mx) ** 2 for x in xs))
    dy = math.sqrt(sum((y - my) ** 2 for y in ys))
    if dx == 0.0 or dy == 0.0:
        return None
    val = num / (dx * dy)
    return round(max(-1.0, min(1.0, val)), 4)


def compute_correlation_matrix(
    series_by_symbol: dict[str, list[tuple[int, float]]],
    bucket_ms: int = 3_600_000,
) -> dict[str, Any]:
    bucketed: dict[str, dict[int, float]] = {}
    for sym, pts in series_by_symbol.items():
        mapping: dict[int, float] = {}
        for ts, price in sorted(pts, key=lambda p: p[0]):
            mapping[ts // bucket_ms] = price
        bucketed[sym] = mapping

    symbols = sorted(bucketed.keys())
    matrix: dict[str, dict[str, float | None]] = {s: {} for s in symbols}
    pairs: list[dict[str, Any]] = []

    for i, s1 in enumerate(symbols):
        for j, s2 in enumerate(symbols):
            if i == j:
                matrix[s1][s2] = 1.0
                continue
            if j < i:
                matrix[s1][s2] = matrix[s2][s1]
                continue
            common = sorted(set(bucketed[s1]).intersection(bucketed[s2]))
            xs = [bucketed[s1][k] for k in common]
            ys = [bucketed[s2][k] for k in common]
            corr = _pearson(xs, ys)
            matrix[s1][s2] = corr
            pairs.append({"a": s1, "b": s2, "correlation": corr, "samples": len(common)})

    return {"symbols": symbols, "matrix": matrix, "pairs": pairs}
