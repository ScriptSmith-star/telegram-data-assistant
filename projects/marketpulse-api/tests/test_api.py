from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from marketpulse.app import create_app
from marketpulse.config import Settings
from marketpulse.market_client import MockMarketClient


def _make_client(**kwargs: object) -> tuple[TestClient, MockMarketClient]:
    now = 1_700_000_000_000
    mock = MockMarketClient(clock_ms=lambda: now)
    mock.set_override("BTC", 65_000.0)
    mock.set_override("EUR", 0.92)
    settings = Settings(database_path=":memory:", provider="mock", **kwargs)  # type: ignore[arg-type]
    app = create_app(settings, upstream_client=mock, clock_ms=lambda: now)
    return TestClient(app), mock


def test_health_and_security_headers() -> None:
    client, _ = _make_client()
    with client:
        r = client.get("/health")
        assert r.status_code == 200
        body = r.json()
        assert body["status"] == "ok"
        assert body["db"] == "ok"
        assert r.headers["x-content-type-options"] == "nosniff"
        assert r.headers["x-frame-options"] == "DENY"
        assert "x-request-id" in r.headers


def test_quotes_convert_and_assets() -> None:
    client, _ = _make_client()
    with client:
        assets = client.get("/api/v1/assets").json()
        assert assets["count"] == 18

        q = client.get("/api/v1/quotes?symbols=btc,eur").json()
        assert q["count"] == 2
        assert q["is_demo"] is True

        conv = client.post("/api/v1/convert", json={"amount": 0.5, "from": "BTC", "to": "EUR"}).json()
        assert round(conv["result"], 2) == 29_900.0

        bad = client.get("/api/v1/quotes?symbols=NOPE")
        assert bad.status_code == 404
        assert bad.json()["code"] == "UNKNOWN_SYMBOL"
        assert bad.json()["error_id"].startswith("MP-")


def test_snapshot_ingest_idempotent_and_analytics() -> None:
    client, _ = _make_client()
    with client:
        base = 1_700_000_000_000 - 10 * 3_600_000
        snaps = [
            {"symbol": "BTC", "price": 60_000 + i * 1000, "quote": "USD", "source": "bot", "ts_ms": base + i * 3_600_000}
            for i in range(6)
        ]
        r1 = client.post("/api/v1/snapshots/ingest", json={"snapshots": snaps})
        assert r1.status_code == 200
        assert r1.json()["inserted"] == 6

        r2 = client.post("/api/v1/snapshots/ingest", json={"snapshots": snaps})
        assert r2.json()["inserted"] == 0
        assert r2.json()["duplicates_ignored"] == 6

        a = client.get("/api/v1/analytics/BTC?window=24h").json()
        assert a["count"] >= 6
        assert a["trend"] == "bullish"

        corr = client.get("/api/v1/analytics/correlation?symbols=BTC,ETH&window=7d")
        assert corr.status_code == 200
        assert "matrix" in corr.json()


def test_dataset_upload_aggregate_export_delete() -> None:
    client, _ = _make_client()
    csv_data = b"region,category,revenue,note\nEMEA,Pro,100,ok\nEMEA,Pro,250,ok\nNA,Starter,50,=evil\nEMEA,Pro,100,ok\n"
    with client:
        up = client.post("/api/v1/datasets/upload", files={"file": ("../weird/sales.csv", csv_data, "text/csv")})
        assert up.status_code == 201
        body = up.json()
        ds_id = body["id"]
        assert body["filename"] == "sales.csv"
        assert body["rows_count"] == 4
        assert body["duplicate_rows"] == 1

        lst = client.get("/api/v1/datasets").json()
        assert lst["total"] == 1

        agg = client.post(
            f"/api/v1/datasets/{ds_id}/aggregate",
            json={"group_by": "region", "metric": "revenue", "ops": ["count", "sum", "max"]},
        ).json()
        assert agg["groups"][0]["region"] == "EMEA"
        assert agg["groups"][0]["sum"] == 450.0

        exp_csv = client.get(f"/api/v1/datasets/{ds_id}/export?format=csv")
        assert exp_csv.status_code == 200
        assert "text/csv" in exp_csv.headers["content-type"]
        assert "column,inferred_type" in exp_csv.text

        exp_json = client.get(f"/api/v1/datasets/{ds_id}/export?format=json")
        assert exp_json.status_code == 200
        assert exp_json.json()["rows_count"] == 4

        dl = client.delete(f"/api/v1/datasets/{ds_id}")
        assert dl.status_code == 200
        assert client.get(f"/api/v1/datasets/{ds_id}").status_code == 404


def test_profile_json_and_oversized_upload() -> None:
    client, _ = _make_client(max_upload_bytes=1024)
    with client:
        big = client.post("/api/v1/datasets/upload", files={"file": ("big.csv", b"a\n" + b"x" * 2000, "text/csv")})
        assert big.status_code == 413
        assert big.json()["code"] == "FILE_TOO_LARGE"

        pj = client.post(
            "/api/v1/datasets/profile-json",
            json={"filename": "orders.json", "records": [{"region": "EMEA", "val": 10}, {"region": "NA", "val": 20}]},
        )
        assert pj.status_code == 201
        assert pj.json()["rows_count"] == 2


def test_api_key_auth_enforced() -> None:
    client, _ = _make_client(api_key="super-secret-test-key-12345")
    with client:
        # /health stays public
        assert client.get("/health").status_code == 200
        assert client.get("/api/v1/assets").status_code == 401
        assert client.get("/api/v1/assets", headers={"X-API-Key": "wrong"}).status_code == 401
        assert client.get("/api/v1/assets", headers={"X-API-Key": "super-secret-test-key-12345"}).status_code == 200


def test_rate_limiting_returns_429() -> None:
    client, _ = _make_client(rate_limit_per_min=3)
    with client:
        for _ in range(3):
            assert client.get("/api/v1/assets").status_code == 200
        r = client.get("/api/v1/assets")
        assert r.status_code == 429
        assert r.json()["code"] == "RATE_LIMITED"
        assert "retry-after" in r.headers


def test_provider_failure_returns_503_and_logs_error_event() -> None:
    now = 1_700_000_000_000
    mock = MockMarketClient(clock_ms=lambda: now)
    mock.set_fail_mode(True)
    app = create_app(Settings(database_path=":memory:", provider="mock"), upstream_client=mock, clock_ms=lambda: now)
    with TestClient(app) as client:
        r = client.get("/api/v1/quotes?symbols=ADA")
        assert r.status_code == 503
        err_id = r.json()["error_id"]
        assert "Traceback" not in r.text
        errs = client.get("/api/v1/errors").json()
        assert any(e["error_id"] == err_id for e in errs["errors"])


def test_validation_error_format() -> None:
    client, _ = _make_client()
    with client:
        r = client.post("/api/v1/convert", json={"amount": -5, "from": "BTC", "to": "EUR"})
        assert r.status_code == 422
        assert r.json()["code"] == "VALIDATION_ERROR"
        assert "issues" in r.json()["details"]


def test_samples_sales_csv_end_to_end() -> None:
    sample = Path(__file__).resolve().parents[3] / "samples" / "sales.csv"
    if not sample.exists():
        return
    client, _ = _make_client()
    with client:
        up = client.post("/api/v1/datasets/upload", files={"file": ("sales.csv", sample.read_bytes(), "text/csv")})
        assert up.status_code == 201
        assert up.json()["rows_count"] == 50
        assert up.json()["duplicate_rows"] == 2


def test_production_requires_strong_non_placeholder_api_key() -> None:
    import pytest
    from pydantic import ValidationError

    from marketpulse.config import Settings

    for bad_key in (
        "",
        "   ",
        "too-short-key",
        "changeme-in-production-000000000000",
        "replace-with-your-api-key-0000000000",
        "sample-key-for-testing-0000000000000",
        "z" * 48,
    ):
        with pytest.raises(ValidationError):
            Settings(app_env="production", database_path=":memory:", api_key=bad_key)

    with pytest.raises(ValidationError):
        Settings(app_env="staging", database_path=":memory:", api_key="")

    strong = "K9mP2vQ8xL4nR7tW1yB5cF0hJ3dG6sA9eU2iO4pZ"
    ok_cfg = Settings(app_env="production", database_path=":memory:", api_key=strong)
    assert ok_cfg.api_key == strong
    assert ok_cfg.docs_enabled is False


def test_production_auth_401_and_200_docs_disabled_and_no_key_leak(caplog: object) -> None:
    from fastapi.testclient import TestClient

    from marketpulse.app import create_app
    from marketpulse.config import Settings

    strong = "K9mP2vQ8xL4nR7tW1yB5cF0hJ3dG6sA9eU2iO4pZ"
    wrong = "WrongSubmittedKey-MustNotAppearInLogs-99"
    cfg = Settings(app_env="production", database_path=":memory:", api_key=strong, rate_limit_per_min=50)
    with TestClient(create_app(cfg)) as client:
        # Public probe only
        h = client.get("/health")
        assert h.status_code == 200
        assert h.json()["auth_enabled"] is True

        # OpenAPI/docs disabled in production by default
        assert client.get("/docs").status_code == 404
        assert client.get("/redoc").status_code == 404
        assert client.get("/openapi.json").status_code == 404

        protected_paths = [
            "/metrics",
            "/api/v1/assets",
            "/api/v1/quotes?symbols=BTC",
            "/api/v1/datasets",
            "/api/v1/errors",
        ]
        for path in protected_paths:
            r_missing = client.get(path)
            assert r_missing.status_code == 401, f"{path} missing key -> {r_missing.status_code}"
            assert strong not in r_missing.text

            r_wrong = client.get(path, headers={"X-API-Key": wrong})
            assert r_wrong.status_code == 401, f"{path} wrong key -> {r_wrong.status_code}"
            assert strong not in r_wrong.text
            assert wrong not in r_wrong.text

            r_ok = client.get(path, headers={"X-API-Key": strong})
            assert r_ok.status_code == 200, f"{path} valid key -> {r_ok.status_code}"
            assert r_ok.headers.get("x-content-type-options") == "nosniff"
            assert strong not in r_ok.text

    # Neither configured key nor wrong key may appear in captured logs
    log_blob = getattr(caplog, "text", "")
    assert strong not in log_blob
    assert wrong not in log_blob

    # Rate limit returns 429 with Retry-After and nosniff
    rl_cfg = Settings(app_env="production", database_path=":memory:", api_key=strong, rate_limit_per_min=2)
    with TestClient(create_app(rl_cfg)) as rl_client:
        hdr = {"X-API-Key": strong}
        assert rl_client.get("/api/v1/assets", headers=hdr).status_code == 200
        assert rl_client.get("/api/v1/assets", headers=hdr).status_code == 200
        r429 = rl_client.get("/api/v1/assets", headers=hdr)
        assert r429.status_code == 429
        assert "retry-after" in r429.headers
        assert r429.headers.get("x-content-type-options") == "nosniff"
        assert r429.json()["code"] == "RATE_LIMITED"
