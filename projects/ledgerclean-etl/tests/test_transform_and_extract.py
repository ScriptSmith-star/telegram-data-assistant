from __future__ import annotations

from pathlib import Path

import httpx
import pytest

from ledgerclean.extract import discover_files, extract_file
from ledgerclean.fx import load_fx_rates
from ledgerclean.transform import (
    canonicalize_row,
    detect_date_preference,
    mask_and_hash_email,
    neutralize_csv_cell,
    parse_date,
    parse_money,
    transform_rows,
)


def test_parse_money_formats() -> None:
    assert parse_money("$1,234.50") == 1234.5
    assert parse_money("2.400,00") == 2400.0
    assert parse_money("89,50 EUR") == 89.5
    assert parse_money(44000) == 44000.0
    assert parse_money("not-a-number") is None


def test_date_preference_and_parsing() -> None:
    assert detect_date_preference(["02/10/2026", "14/10/2026"]) is False
    assert detect_date_preference(["10/19/2026", "11/02/2026"]) is True
    assert parse_date("2026-10-03") is not None
    assert parse_date("02/10/2026", prefer_mdy=False).strftime("%Y-%m-%d") == "2026-10-02"  # type: ignore[union-attr]
    assert parse_date("10/19/2026", prefer_mdy=True).strftime("%Y-%m-%d") == "2026-10-19"  # type: ignore[union-attr]
    assert parse_date("2026-99-45") is None


def test_mask_and_hash_email_deterministic() -> None:
    m1, h1 = mask_and_hash_email("Sara.Muller@Nordic.Example", "salt-1")
    m2, h2 = mask_and_hash_email("sara.muller@nordic.example", "salt-1")
    _, h3 = mask_and_hash_email("sara.muller@nordic.example", "salt-2")
    assert m1 == "s***r@n***.example"
    assert m1 == m2 and h1 == h2
    assert h1 != h3
    assert "sara" not in h1 and "@" not in h1


def test_neutralize_csv_cell() -> None:
    assert neutralize_csv_cell("=CMD|' /C calc'!A0").startswith("'=")
    assert neutralize_csv_cell("+SUM(1,2)") == "'+SUM(1,2)"
    assert neutralize_csv_cell("-15.25") == "-15.25"
    assert neutralize_csv_cell(42) == "42"
    assert neutralize_csv_cell("Standard") == "Standard"


def test_canonicalize_aliases() -> None:
    c = canonicalize_row({"orderId": "1", "cust_email": "a@b.com", "total_amount": "10", "qty": "2"})
    assert c["order_id"] == "1"
    assert c["customer_email"] == "a@b.com"
    assert c["amount"] == "10"
    assert c["quantity"] == "2"


def test_transform_quarantines_invalid_rows() -> None:
    rates = {"USD": 1.0, "EUR": 0.92}
    rows = [
        (1, {"order_id": "", "date": "2026-10-01", "amount": "10", "qty": "1", "currency": "USD"}),
        (2, {"order_id": "A2", "date": "bad", "amount": "10", "qty": "1", "currency": "USD"}),
        (3, {"order_id": "A3", "date": "2026-10-01", "amount": "0", "qty": "1", "currency": "USD"}),
        (4, {"order_id": "A4", "date": "2026-10-01", "amount": "10", "qty": "0", "currency": "USD"}),
        (5, {"order_id": "A5", "date": "2026-10-01", "amount": "10", "qty": "1", "currency": "ZZZ"}),
        (6, {"order_id": "A6", "date": "2026-10-01", "amount": "10", "qty": "1", "currency": "USD", "email": "nope"}),
        (7, {"order_id": "A7", "date": "2026-10-01", "amount": "10", "qty": "1", "currency": "USD", "status": "weird"}),
        (8, {"order_id": "OK1", "date": "2026-10-01", "amount": "92,00", "qty": "2", "currency": "EUR", "email": "u@ex.com"}),
    ]
    clean, q = transform_rows(rows, source_file="t.csv", fx_rates=rates, pii_salt="s")
    assert len(clean) == 1
    assert clean[0].amount_usd == 100.0
    codes = {r.reason_code for r in q}
    assert codes == {
        "MISSING_ORDER_ID",
        "INVALID_DATE",
        "INVALID_AMOUNT",
        "INVALID_QUANTITY",
        "UNSUPPORTED_CURRENCY",
        "INVALID_EMAIL",
        "INVALID_STATUS",
    }


def test_extract_bom_and_jsonl(tmp_path: Path) -> None:
    p_csv = tmp_path / "a.csv"
    p_csv.write_bytes(b"\xef\xbb\xbforder_id;amount\n1;10,50\n")
    ex = extract_file(p_csv)
    assert ex.rows[0][1] == {"order_id": "1", "amount": "10,50"}

    p_jsonl = tmp_path / "b.jsonl"
    p_jsonl.write_text('{"orderId":"2"}\n{broken\n', encoding="utf-8")
    ex2 = extract_file(p_jsonl)
    assert len(ex2.rows) == 2
    assert "__parse_error__" in ex2.rows[1][1]

    assert len(discover_files(tmp_path)) == 2


def test_extract_json_array_and_reject_invalid_root(tmp_path: Path) -> None:
    p = tmp_path / "c.json"
    p.write_text('[{"order_id":"1"}]', encoding="utf-8")
    assert len(extract_file(p).rows) == 1

    bad = tmp_path / "bad.json"
    bad.write_text('"just-a-string"', encoding="utf-8")
    with pytest.raises(ValueError):
        extract_file(bad)


def test_load_fx_rates_remote_and_marketpulse_formats() -> None:
    def handler(req: httpx.Request) -> httpx.Response:
        if "er-api" in str(req.url):
            return httpx.Response(200, json={"rates": {"EUR": 0.90}})
        return httpx.Response(200, json={"quotes": [{"symbol": "GBP", "price": 0.80}]})

    transport = httpx.MockTransport(handler)
    r1, src1 = load_fx_rates(mode="live", fx_url="https://er-api.test/latest", transport=transport)
    assert r1["EUR"] == 0.90 and src1.startswith("remote:")

    r2, src2 = load_fx_rates(mode="offline", fx_url="https://mp.test/api/v1/quotes", transport=transport)
    assert r2["GBP"] == 0.80 and src2.startswith("marketpulse:")
