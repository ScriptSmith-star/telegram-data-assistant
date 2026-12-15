from __future__ import annotations

import pytest

from marketpulse.analytics import compute_correlation_matrix, compute_series_analytics
from marketpulse.errors import AppError
from marketpulse.profiler import (
    aggregate_rows,
    detect_delimiter,
    neutralize_csv_cell,
    parse_number,
    profile_csv_bytes,
    render_summary_csv,
)


def test_series_analytics_bullish_and_drawdown() -> None:
    base = 1_700_000_000_000
    pts = [
        (base, 100.0),
        (base + 3600_000, 120.0),
        (base + 7200_000, 90.0),  # 25% drawdown from 120
        (base + 10_800_000, 110.0),
        (base + 14_400_000, 130.0),
    ]
    res = compute_series_analytics("BTC", pts, "24h")
    assert res["count"] == 5
    assert res["return_pct"] == 30.0
    assert res["max_drawdown_pct"] == 25.0
    assert res["sma_5"] == 110.0
    assert res["trend"] == "bullish"


def test_series_analytics_empty() -> None:
    res = compute_series_analytics("BTC", [], "24h")
    assert res["count"] == 0
    assert res["min"] is None
    assert res["trend"] == "neutral"


def test_correlation_matrix_exact() -> None:
    h = 3_600_000
    series = {
        "BTC": [(i * h, float(100 + i * 10)) for i in range(6)],
        "ETH": [(i * h, float(50 + i * 5)) for i in range(6)],
        "EUR": [(i * h, float(200 - i * 2)) for i in range(6)],
    }
    res = compute_correlation_matrix(series)
    assert res["matrix"]["BTC"]["ETH"] == 1.0
    assert res["matrix"]["BTC"]["EUR"] == -1.0
    assert len(res["pairs"]) == 3


def test_parse_number_us_and_eu() -> None:
    assert parse_number("$1,234.50") == 1234.5
    assert parse_number("1.234,50 €") == 1234.5
    assert parse_number("89,50 EUR") == 89.5
    assert parse_number("(42.5)") == -42.5
    assert parse_number("12,5%") == 12.5
    assert parse_number("abc") is None


def test_detect_delimiter_semicolon_with_bom() -> None:
    csv_bytes = "\ufeffname;amount;date\nA;10,50;2025-01-01\nB;20,00;2025-01-02\n".encode()
    assert detect_delimiter("a;b\n1;2\n") == ";"
    summary, rows = profile_csv_bytes(csv_bytes, "eu.csv")
    assert summary["delimiter"] == ";"
    assert summary["rows_count"] == 2
    assert len(rows) == 2
    amt_col = next(c for c in summary["columns"] if c["name"] == "amount")
    assert amt_col["inferred_type"] == "number"
    assert amt_col["numeric"]["sum"] == 30.5


def test_profiler_rejects_binary_and_empty() -> None:
    with pytest.raises(AppError) as exc1:
        profile_csv_bytes(b"\x89PNG\r\n\x1a\n\x00\x00", "img.png")
    assert exc1.value.code == "INVALID_FILE"

    with pytest.raises(AppError) as exc2:
        profile_csv_bytes(b"   \n  ", "empty.csv")
    assert exc2.value.code == "EMPTY_FILE"


def test_profiler_formula_injection_neutralization() -> None:
    assert neutralize_csv_cell("=CMD|' /C calc'!A0").startswith("'=")
    assert neutralize_csv_cell("+SUM(1,2)") == "'+SUM(1,2)"
    assert neutralize_csv_cell("-42.5") == "-42.5"
    assert neutralize_csv_cell(-100) == "-100"
    assert neutralize_csv_cell("@evil") == "'@evil"

    raw = b"label,=note,qty\na,+SUM(1;2),10\nb,+SUM(1;2),20\n"
    summary, _ = profile_csv_bytes(raw, "inj.csv")
    out = render_summary_csv(summary)
    assert "\n'=note," in out
    assert ",'+SUM(1;2)" in out


def test_aggregate_rows_groupby() -> None:
    rows = [
        {"region": "EMEA", "rev": "100"},
        {"region": "EMEA", "rev": "200"},
        {"region": "NA", "rev": "50"},
    ]
    res = aggregate_rows(rows, "region", "rev", ["count", "sum", "mean"])
    assert res[0] == {"region": "EMEA", "count": 2, "sum": 300.0, "mean": 150.0}
    assert res[1] == {"region": "NA", "count": 1, "sum": 50.0, "mean": 50.0}

    with pytest.raises(AppError) as exc:
        aggregate_rows(rows, "missing_col")
    assert exc.value.code == "UNKNOWN_COLUMN"
