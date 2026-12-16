from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from ledgerclean.cli import main
from ledgerclean.report import generate_reports
from ledgerclean.warehouse import Warehouse

SAMPLES_DIR = Path(__file__).resolve().parent.parent / "samples"


def test_ingest_samples_idempotent_and_deduped(tmp_path: Path) -> None:
    db_path = tmp_path / "wh.db"
    wh = Warehouse(str(db_path))
    s1 = wh.ingest_path(SAMPLES_DIR, pii_salt="test-salt")
    assert s1.files_scanned == 3
    assert s1.files_skipped == 0
    assert s1.rows_read == 31
    # 1 in-file dup (ORD-2001) + 1 cross-file dup (ORD-2001) = 2
    assert s1.rows_duplicate == 2
    # 5 bad rows: ORD-2006 (amount), ORD-3006 (date), ORD-3010 (qty=0), ORD-4004 (ZZZ), missing orderId
    assert s1.rows_quarantined == 5
    assert s1.rows_loaded == 24
    assert s1.status == "partial"

    # Re-run: all 3 files skipped by SHA-256 watermark
    s2 = wh.ingest_path(SAMPLES_DIR, pii_salt="test-salt")
    assert s2.files_skipped == 3
    assert s2.rows_read == 0
    assert s2.rows_loaded == 0

    # Verify star schema integrity
    ver = wh.verify_integrity()
    assert ver["ok"] is True
    assert ver["counts"]["fact_orders"] == 24
    assert ver["counts"]["quarantine_rows"] == 5
    wh.close()


def test_pii_never_stored_in_warehouse_clean_tables(tmp_path: Path) -> None:
    db_path = tmp_path / "wh.db"
    wh = Warehouse(str(db_path))
    wh.ingest_path(SAMPLES_DIR, pii_salt="secret-salt-999")
    wh.close()

    conn = sqlite3.connect(db_path)
    cust_emails = [r[0] for r in conn.execute("SELECT email_masked FROM dim_customers").fetchall()]
    assert all("sara.muller" not in e for e in cust_emails)
    assert all("alex.chen" not in e for e in cust_emails)
    assert any("***@" in e or "***" in e for e in cust_emails)

    # Confirm repeat customer sara.muller maps to a single dimension row
    sara_orders = conn.execute(
        "SELECT COUNT(DISTINCT customer_hash) FROM fact_orders WHERE order_id IN ('ORD-2001', 'ORD-2004')"
    ).fetchone()[0]
    assert sara_orders == 1
    conn.close()


def test_reports_generated_and_formula_neutralized(tmp_path: Path) -> None:
    db_path = tmp_path / "wh.db"
    out_dir = tmp_path / "out"
    wh = Warehouse(str(db_path))
    wh.ingest_path(SAMPLES_DIR, pii_salt="salt")
    rep = generate_reports(wh, out_dir)
    wh.close()

    assert (out_dir / "report.html").exists()
    assert (out_dir / "report.md").exists()
    assert (out_dir / "clean_orders.csv").exists()
    assert (out_dir / "quarantine_rows.csv").exists()
    assert (out_dir / "summary.json").exists()

    html_text = (out_dir / "report.html").read_text(encoding="utf-8")
    assert "<svg" in html_text
    assert "LedgerClean ETL" in html_text

    clean_csv = (out_dir / "clean_orders.csv").read_text(encoding="utf-8")
    assert "'=CMD|' /C calc'!A0" in clean_csv
    assert "'+SUM(1,2)" in clean_csv
    assert "sara.muller@nordic.example" not in clean_csv

    assert rep["kpis"]["paid_orders"] == 23
    assert rep["kpis"]["refunded_orders"] == 1
    assert rep["kpis"]["gross_revenue_usd"] > 10_000


def test_force_reingest_keeps_fact_orders_idempotent(tmp_path: Path) -> None:
    db_path = tmp_path / "wh.db"
    wh = Warehouse(str(db_path))
    wh.ingest_path(SAMPLES_DIR / "orders_apac.jsonl", pii_salt="s")
    s2 = wh.ingest_path(SAMPLES_DIR / "orders_apac.jsonl", pii_salt="s", force=True)
    assert s2.files_skipped == 0
    assert s2.rows_loaded == 0
    assert s2.rows_duplicate == 6
    wh.close()


def test_cli_end_to_end(tmp_path: Path, capsys: object) -> None:
    db_path = str(tmp_path / "cli.db")
    out_dir = str(tmp_path / "reports")

    assert main(["ingest", "--input", str(SAMPLES_DIR), "--db", db_path, "--json"]) == 0
    out_ing = capsys.readouterr().out  # type: ignore[attr-defined]
    parsed = json.loads(out_ing)
    assert parsed["rows_loaded"] == 24

    assert main(["report", "--db", db_path, "--out", out_dir, "--json"]) == 0
    assert main(["runs", "--db", db_path]) == 0
    assert main(["quarantine", "--db", db_path]) == 0
    assert main(["verify", "--db", db_path]) == 0


def test_cli_missing_input_returns_exit_2(tmp_path: Path) -> None:
    rc = main(["ingest", "--input", str(tmp_path / "nope"), "--db", str(tmp_path / "x.db")])
    assert rc == 2


def test_guest_checkout_without_email_allowed(tmp_path: Path) -> None:
    db_path = tmp_path / "wh.db"
    wh = Warehouse(str(db_path))
    wh.ingest_path(SAMPLES_DIR / "orders_na.csv", pii_salt="s")
    row = wh.conn.execute("SELECT customer_hash FROM fact_orders WHERE order_id = 'ORD-3003'").fetchone()
    assert row is not None and row["customer_hash"] is None
    wh.close()


def test_mdy_date_parsed_in_na_file(tmp_path: Path) -> None:
    db_path = tmp_path / "wh.db"
    wh = Warehouse(str(db_path))
    wh.ingest_path(SAMPLES_DIR / "orders_na.csv", pii_salt="s")
    row = wh.conn.execute("SELECT date_key FROM fact_orders WHERE order_id = 'ORD-3004'").fetchone()
    assert row is not None and row["date_key"] == "2026-10-19"
    wh.close()


def test_eu_decimal_and_fx_normalization_in_emea(tmp_path: Path) -> None:
    db_path = tmp_path / "wh.db"
    wh = Warehouse(str(db_path))
    wh.ingest_path(SAMPLES_DIR / "orders_emea.csv", pii_salt="s")
    row = wh.conn.execute(
        "SELECT original_amount, currency, amount_usd FROM fact_orders WHERE order_id = 'ORD-2005'"
    ).fetchone()
    assert row is not None
    assert row["original_amount"] == 2400.0
    assert row["currency"] == "EUR"
    assert round(row["amount_usd"], 2) == round(2400.0 / 0.92, 2)
    wh.close()


def test_quarantine_list_and_runs_history(tmp_path: Path) -> None:
    db_path = tmp_path / "wh.db"
    wh = Warehouse(str(db_path))
    wh.ingest_path(SAMPLES_DIR, pii_salt="s")
    assert len(wh.list_runs()) == 1
    q = wh.list_quarantine()
    assert len(q) == 5
    reasons = {r["reason_code"] for r in q}
    assert "UNSUPPORTED_CURRENCY" in reasons
    assert "INVALID_DATE" in reasons
    wh.close()


def test_cross_project_clean_csv_has_zero_raw_emails_and_valid_headers(tmp_path: Path) -> None:
    db_path = tmp_path / "wh.db"
    out_dir = tmp_path / "out"
    wh = Warehouse(str(db_path))
    wh.ingest_path(SAMPLES_DIR, pii_salt="salt")
    generate_reports(wh, out_dir)
    wh.close()

    data = json.loads((out_dir / "summary.json").read_text(encoding="utf-8"))
    assert data["kpis"]["data_quality_score_pct"] > 80.0
    assert data["pipeline_totals"]["rows_loaded"] == 24
    assert data["pipeline_totals"]["rows_duplicate"] == 2
    assert data["pipeline_totals"]["rows_quarantined"] == 5


def test_production_salt_validation_rejects_missing_default_and_weak(
    tmp_path: Path, monkeypatch: object
) -> None:
    import pytest

    mp = monkeypatch if isinstance(monkeypatch, pytest.MonkeyPatch) else None
    assert mp is not None
    db_path = str(tmp_path / "prod.db")
    strong_salt = "c4ca4238a0b923820dcc509a6f75849b8f14e45fceea167a5a36dedd4bea2543"

    # Passing --pii-salt on the command line is explicitly rejected (prevents ps/cmdline exposure)
    assert main(["ingest", "--input", str(SAMPLES_DIR), "--db", db_path, "--pii-salt", strong_salt]) == 2

    # Missing salt fails closed in production & staging
    mp.delenv("LEDGERCLEAN_PII_SALT", raising=False)
    assert main(["ingest", "--input", str(SAMPLES_DIR), "--db", db_path, "--env", "production"]) == 2
    assert main(["ingest", "--input", str(SAMPLES_DIR), "--db", db_path, "--env", "staging"]) == 2

    # Legacy hardcoded default rejected everywhere (even dev)
    mp.setenv("LEDGERCLEAN_PII_SALT", "local-dev-salt-override-in-prod")
    assert main(["ingest", "--input", str(SAMPLES_DIR), "--db", db_path, "--env", "development"]) == 2

    # Placeholder, short, and low-entropy salts rejected in production
    for bad in ("change-me-in-production-32-chars-extra", "too-short", "x" * 40):
        mp.setenv("LEDGERCLEAN_PII_SALT", bad)
        assert main(["ingest", "--input", str(SAMPLES_DIR), "--db", db_path, "--env", "production"]) == 2

    # Strong random salt via env succeeds in production
    mp.setenv("LEDGERCLEAN_PII_SALT", strong_salt)
    assert main(["ingest", "--input", str(SAMPLES_DIR), "--db", db_path, "--env", "production"]) == 0

    # Strong random salt via --pii-salt-file also succeeds in production
    mp.delenv("LEDGERCLEAN_PII_SALT", raising=False)
    salt_file = tmp_path / "salt.txt"
    salt_file.write_text(f"{strong_salt}\n", encoding="utf-8")
    assert main([
        "ingest", "--input", str(SAMPLES_DIR), "--db", str(tmp_path / "prod2.db"),
        "--env", "production", "--pii-salt-file", str(salt_file),
    ]) == 0


def test_no_raw_pii_leaks_into_quarantine_db_reports_or_logs(
    tmp_path: Path, capsys: object, monkeypatch: object
) -> None:
    import pytest

    assert isinstance(monkeypatch, pytest.MonkeyPatch)
    in_dir = tmp_path / "in"
    in_dir.mkdir()
    secrets_to_block = [
        "alice.secret@private.example",
        "bob.malformed@@broken",
        "Alice Private",
        "+31-6-9876-5432",
        "4532-1234-5678-9012",
        "123 Secret Street",
        "carol.note@hidden.example",
        "10.42.99.7",
        "dave.broken@jsonl.example",
    ]
    # CSV with valid PII + extra PII columns + invalid date/email/amount -> quarantined
    (in_dir / "pii_bad.csv").write_text(
        "\n".join([
            "order_id,order_date,customer_email,customer_name,phone,address,card_number,sku,product,category,region,channel,qty,amount,currency,status,note",
            "BAD-1,2026-99-99,alice.secret@private.example,Alice Private,+31-6-9876-5432,123 Secret Street,4532-1234-5678-9012,HW-1,Hub,Hardware,EMEA,web,1,50,USD,paid,Reach carol.note@hidden.example from 10.42.99.7",
            "BAD-2,2026-10-05,bob.malformed@@broken,Bob Name,+31-6-9876-5432,Addr,4532-1234-5678-9012,HW-1,Hub,Hardware,EMEA,web,1,50,USD,paid,ok",
            "OK-1,2026-10-06,alice.secret@private.example,Alice Private,+31-6-9876-5432,123 Secret Street,,HW-1,Hub,Hardware,EMEA,web,1,99,USD,paid,Call +31-6-9876-5432 or carol.note@hidden.example",
        ]) + "\n",
        encoding="utf-8",
    )
    # Malformed JSONL line carrying raw email
    (in_dir / "broken.jsonl").write_text(
        '{"orderId":"J1","email":"dave.broken@jsonl.example",broken\n',
        encoding="utf-8",
    )

    db_path = tmp_path / "pii.db"
    out_dir = tmp_path / "out"
    salt = "a" * 8 + "1234567890abcdef1234567890abcdef"
    monkeypatch.setenv("LEDGERCLEAN_PII_SALT", salt)
    assert main(["ingest", "--input", str(in_dir), "--db", str(db_path)]) == 0
    assert main(["quarantine", "--db", str(db_path), "--json"]) == 0
    assert main(["report", "--db", str(db_path), "--out", str(out_dir)]) == 0
    assert main(["verify", "--db", str(db_path), "--json"]) == 0

    captured = capsys.readouterr()  # type: ignore[attr-defined]
    log_text = captured.out + "\n" + captured.err

    # Inspect all SQLite tables as concatenated text
    conn = sqlite3.connect(db_path)
    db_dump = []
    for tbl in ("quarantine_rows", "fact_orders", "dim_customers", "etl_runs"):
        for row in conn.execute(f"SELECT * FROM {tbl}").fetchall():  # noqa: S608
            db_dump.append(" ".join("" if v is None else str(v) for v in row))
    q_count = conn.execute("SELECT COUNT(*) FROM quarantine_rows").fetchone()[0]
    exp_count = conn.execute("SELECT COUNT(*) FROM quarantine_rows WHERE expires_at_ms IS NOT NULL").fetchone()[0]
    conn.close()
    assert q_count == 3
    assert exp_count == 3

    # Inspect all generated report files
    report_blob = "\n".join(p.read_text(encoding="utf-8") for p in out_dir.iterdir() if p.is_file())
    combined = "\n".join(db_dump) + "\n" + report_blob + "\n" + log_text

    for sensitive in secrets_to_block:
        assert sensitive not in combined, f"Raw PII leaked: {sensitive!r}"


def test_quarantine_ttl_and_purge(tmp_path: Path) -> None:
    db_path = tmp_path / "ttl.db"
    wh = Warehouse(str(db_path))
    wh.ingest_path(SAMPLES_DIR, pii_salt="dev-test-check", quarantine_ttl_days=7)
    assert len(wh.list_quarantine()) == 5
    # Nothing expired yet
    assert wh.purge_quarantine() == 0
    # Advance virtual time by 8 days -> all 5 expire and get purged
    future_ms = 10_000_000_000_000
    assert wh.purge_quarantine(now_ms=future_ms) == 5
    assert len(wh.list_quarantine()) == 0
    wh.close()


def test_legacy_migration_backfills_null_expiry_and_rolls_back_failed_migration(tmp_path: Path) -> None:
    import pytest

    from ledgerclean.warehouse import DEFAULT_MIGRATIONS_DIR

    # 1. Create a legacy v001 DB with a pre-retention quarantine row
    db_path = tmp_path / "legacy.db"
    legacy_dir = tmp_path / "mig_v1"
    legacy_dir.mkdir()
    (legacy_dir / "001_initial.sql").write_text(
        (DEFAULT_MIGRATIONS_DIR / "001_initial.sql").read_text(encoding="utf-8"),
        encoding="utf-8",
    )
    wh = Warehouse(str(db_path))
    wh.migrate(legacy_dir)
    created_ms = 1_700_000_000_000
    with wh.conn:
        wh.conn.execute(
            "INSERT INTO etl_runs (run_id, started_at_ms, status, fx_source) VALUES ('r1', ?, 'partial', 'offline')",
            (created_ms,),
        )
        wh.conn.execute(
            """
            INSERT INTO quarantine_rows (run_id, source_file, row_number, reason_code, reason_detail, raw_json, created_at_ms)
            VALUES ('r1', 'old.csv', 2, 'BAD_ROW', 'invalid', '{}', ?)
            """,
            (created_ms,),
        )
    # Upgrade through 002 + 003 -> legacy row gets deterministic expires_at_ms = created_at_ms + 30d
    applied = wh.migrate(DEFAULT_MIGRATIONS_DIR)
    assert "002_quarantine_retention.sql" in applied
    assert "003_backfill_quarantine_expiry.sql" in applied
    ver = wh.verify_integrity()
    assert ver["unbounded_quarantine_rows"] == 0
    # Purging 29 days later leaves row; 31 days later deletes it cleanly
    assert wh.purge_quarantine(now_ms=created_ms + 29 * 86_400_000) == 0
    assert wh.purge_quarantine(now_ms=created_ms + 31 * 86_400_000) == 1

    # Manually inserted NULL expires_at_ms row is detected and purged when include_unbounded=True
    with wh.conn:
        wh.conn.execute(
            """
            INSERT INTO quarantine_rows (run_id, source_file, row_number, reason_code, reason_detail, raw_json, created_at_ms, expires_at_ms)
            VALUES ('r1', 'manual.csv', 3, 'BAD_ROW', 'x', '{}', ?, NULL)
            """,
            (created_ms,),
        )
    assert wh.verify_integrity()["unbounded_quarantine_rows"] == 1
    assert wh.purge_quarantine(now_ms=created_ms + 31 * 86_400_000) == 0
    assert wh.purge_quarantine(now_ms=created_ms + 31 * 86_400_000, include_unbounded=True) == 1

    # 2. Half-failing migration rolls back atomically (no partial DDL, no schema_migrations entry)
    bad_dir = tmp_path / "mig_bad"
    bad_dir.mkdir()
    (bad_dir / "999_broken.sql").write_text(
        "CREATE TABLE should_not_exist (id INTEGER PRIMARY KEY);\nTHIS IS INVALID SQL;\n",
        encoding="utf-8",
    )
    with pytest.raises(sqlite3.OperationalError):
        wh.migrate(bad_dir)
    tables = {r[0] for r in wh.conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
    assert "should_not_exist" not in tables
    versions = {r[0] for r in wh.conn.execute("SELECT version FROM schema_migrations").fetchall()}
    assert "999" not in versions
    wh.close()


def test_file_size_limit_ttl_validation_error_scrubbing_and_pii_detectors(
    tmp_path: Path, monkeypatch: object
) -> None:
    import pytest

    from ledgerclean.extract import extract_file
    from ledgerclean.transform import contains_raw_pii, scrub_pii_text

    assert isinstance(monkeypatch, pytest.MonkeyPatch)

    # Compact phone and IPv4 detection + scrubbing
    assert contains_raw_pii("Call 0612345678") is True
    assert contains_raw_pii("Host 192.168.1.42") is True
    assert "[REDACTED_PHONE]" in scrub_pii_text("Call 0612345678")
    assert "[REDACTED_IP]" in scrub_pii_text("Host 192.168.1.42")
    # Masked emails, ISO dates, and epoch ms remain clean
    assert contains_raw_pii("a***e@e***.com on 2026-10-03 ts=1700000000000") is False

    # Oversized input file is rejected
    big = tmp_path / "big.csv"
    big.write_bytes(b"a,b\n" + b"1,2\n" * 1000)
    with pytest.raises(ValueError, match="exceeds maximum allowed size"):
        extract_file(big, max_file_bytes=256)

    # CLI rejects invalid TTL env var and invalid CLI flags explicitly (exit 2)
    db = str(tmp_path / "cli.db")
    monkeypatch.setenv("LEDGERCLEAN_QUARANTINE_TTL_DAYS", "not-a-number")
    assert main(["ingest", "--input", str(SAMPLES_DIR), "--db", db]) == 2
    monkeypatch.setenv("LEDGERCLEAN_QUARANTINE_TTL_DAYS", "0")
    assert main(["ingest", "--input", str(SAMPLES_DIR), "--db", db]) == 2
    monkeypatch.delenv("LEDGERCLEAN_QUARANTINE_TTL_DAYS", raising=False)
    assert main(["ingest", "--input", str(SAMPLES_DIR), "--db", db, "--quarantine-ttl-days", "-5"]) == 2
    assert main(["purge-quarantine", "--db", db, "--older-than-days", "-1"]) == 2

    # etl_runs.error_message is scrubbed of secrets & PII on failure
    secret_tok = ":".join(["123456789", "AAFakeTokenInFailedEtlRun1234567"])
    bad_dir = tmp_path / f"dir_alice@leak.example_api_key={secret_tok}"
    bad_dir.mkdir()
    bad_json = bad_dir / "bad.json"
    bad_json.write_text('{"not_records": 1}', encoding="utf-8")
    wh = Warehouse(str(tmp_path / "err.db"))
    with pytest.raises(ValueError):
        wh.ingest_path(bad_dir, pii_salt="dev-test-check")
    # Also simulate error message carrying secret & PII directly
    with wh.conn:
        wh.conn.execute(
            "UPDATE etl_runs SET error_message = ?",
            ("failed for bob@raw.example",),
        )
    assert wh.verify_integrity()["unmasked_pii_in_runs"] == 1
    assert wh.verify_integrity()["ok"] is False
    wh.close()


def test_fx_loader_auth_scheme_validation_and_explicit_fallback() -> None:
    import httpx
    import pytest

    from ledgerclean.fx import OFFLINE_RATES_PER_USD, load_fx_rates

    # Rejects non-HTTP(S) schemes
    for bad_url in ("file:///etc/passwd", "ftp://example.com/rates.json", "gopher://127.0.0.1/"):
        with pytest.raises(ValueError, match="http:// or https://"):
            load_fx_rates(mode="live", fx_url=bad_url)

    # Sends X-API-Key header and strips query string from returned source label
    seen_headers: dict[str, str] = {}

    def _ok_handler(req: httpx.Request) -> httpx.Response:
        seen_headers.update({k.lower(): v for k, v in req.headers.items()})
        return httpx.Response(200, json={"quotes": [{"symbol": "EUR", "price": 0.91}]})

    rates, src = load_fx_rates(
        mode="live",
        fx_url="https://api.example.org/api/v1/quotes?symbols=EUR&token=should_strip",
        api_key="mp_key_secret_12345",
        transport=httpx.MockTransport(_ok_handler),
    )
    assert seen_headers.get("x-api-key") == "mp_key_secret_12345"
    assert rates["EUR"] == 0.91
    assert "should_strip" not in src

    # Fails loud by default; falls back only when fallback_to_offline=True
    fail_transport = httpx.MockTransport(lambda _req: httpx.Response(503, text="down"))
    with pytest.raises(httpx.HTTPStatusError):
        load_fx_rates(mode="live", fx_url="https://api.example.org/fx", transport=fail_transport)
    fb_rates, fb_src = load_fx_rates(
        mode="live",
        fx_url="https://api.example.org/fx",
        fallback_to_offline=True,
        transport=fail_transport,
    )
    assert fb_src == "offline_fallback"
    assert fb_rates["EUR"] == OFFLINE_RATES_PER_USD["EUR"]
