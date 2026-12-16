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


def test_production_and_staging_provider_defaults_and_api_key_validation() -> None:
    import pytest
    from pydantic import ValidationError

    from marketpulse.app import create_app
    from marketpulse.config import Settings
    from marketpulse.market_client import LiveMarketClient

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
    # Production and staging MUST default to live (never silently mock) and reject explicit mock.
    prod_cfg = Settings(app_env="production", database_path=":memory:", api_key=strong)
    assert prod_cfg.api_key == strong
    assert prod_cfg.provider == "live"
    assert prod_cfg.docs_enabled is False
    prod_app = create_app(prod_cfg)
    assert isinstance(prod_app.state.market.upstream, LiveMarketClient)
    prod_app.state.db.close()

    staging_cfg = Settings(app_env="staging", database_path=":memory:", api_key=strong)
    assert staging_cfg.provider == "live"
    assert staging_cfg.docs_enabled is False

    for strict_env in ("production", "staging"):
        with pytest.raises(ValidationError, match="PROVIDER=mock"):
            Settings(app_env=strict_env, database_path=":memory:", api_key=strong, provider="mock")

    # Development/test remain zero-config offline friendly (mock by default).
    dev_cfg = Settings(app_env="development", database_path=":memory:")
    assert dev_cfg.provider == "mock"
    assert dev_cfg.docs_enabled is True


def test_enable_docs_toggle_true_and_false() -> None:
    from fastapi.testclient import TestClient

    from marketpulse.app import create_app
    from marketpulse.config import Settings
    from marketpulse.market_client import MockMarketClient

    strong = "K9mP2vQ8xL4nR7tW1yB5cF0hJ3dG6sA9eU2iO4pZ"

    # Explicit ENABLE_DOCS=true in production enables /docs and /openapi.json (API still requires auth)
    cfg_on = Settings(app_env="production", database_path=":memory:", api_key=strong, enable_docs=True)
    with TestClient(create_app(cfg_on, upstream_client=MockMarketClient())) as c_on:
        assert c_on.get("/docs").status_code == 200
        assert c_on.get("/openapi.json").status_code == 200
        assert c_on.get("/api/v1/assets").status_code == 401

    # Explicit ENABLE_DOCS=false in development hides /docs and /openapi.json
    cfg_off = Settings(app_env="development", database_path=":memory:", enable_docs=False)
    with TestClient(create_app(cfg_off)) as c_off:
        assert c_off.get("/docs").status_code == 404
        assert c_off.get("/redoc").status_code == 404
        assert c_off.get("/openapi.json").status_code == 404


def test_production_auth_all_routes_and_real_log_stream_redaction() -> None:
    import io
    import logging

    from fastapi.testclient import TestClient

    from marketpulse.app import create_app
    from marketpulse.config import Settings
    from marketpulse.logging_utils import JsonFormatter
    from marketpulse.market_client import MockMarketClient

    strong = "K9mP2vQ8xL4nR7tW1yB5cF0hJ3dG6sA9eU2iO4pZ"
    wrong = "WrongSubmittedKey-MustNotAppearInLogs-99"
    tg_tok = ":".join(["123456789", "AAFakeTelegramBotTokenForRedactionCheck"])
    bearer = "eyJhbGciOiJIUzI1NiJ9.synthetic-token-mp"
    raw_email = "alice.secret@example.org"

    # Attach StreamHandler directly to marketpulse logger (which has propagate=False)
    stream = io.StringIO()
    mp_logger = logging.getLogger("marketpulse")
    handler = logging.StreamHandler(stream)
    handler.setFormatter(JsonFormatter())
    mp_logger.addHandler(handler)
    try:
        cfg = Settings(app_env="production", database_path=":memory:", api_key=strong, rate_limit_per_min=200)
        with TestClient(create_app(cfg, upstream_client=MockMarketClient())) as client:
            # Public probe only
            h = client.get("/health")
            assert h.status_code == 200
            assert h.json()["auth_enabled"] is True

            # OpenAPI/docs disabled in production by default
            assert client.get("/docs").status_code == 404
            assert client.get("/redoc").status_code == 404
            assert client.get("/openapi.json").status_code == 404

            # Verify every single non-/health route (GET, POST, DELETE) enforces X-API-Key
            protected_requests: list[tuple[str, str, dict[str, object]]] = [
                ("GET", "/metrics", {}),
                ("GET", "/api/v1/assets", {}),
                ("GET", "/api/v1/quotes?symbols=BTC", {}),
                ("POST", "/api/v1/convert", {"json": {"amount": 1, "from_symbol": "BTC", "to_symbol": "USD"}}),
                ("POST", "/api/v1/snapshots/ingest", {"json": {"snapshots": []}}),
                ("GET", "/api/v1/analytics/correlation?symbols=BTC,ETH", {}),
                ("GET", "/api/v1/analytics/BTC", {}),
                ("POST", "/api/v1/datasets/upload", {"files": {"file": ("a.csv", b"x,y\n1,2\n", "text/csv")}}),
                ("POST", "/api/v1/datasets/profile-json", {"json": {"filename": "a.json", "records": [{"x": 1}]}}),
                ("GET", "/api/v1/datasets", {}),
                ("GET", "/api/v1/datasets/ds_missing", {}),
                ("POST", "/api/v1/datasets/ds_missing/aggregate", {"json": {"group_by": "x", "metric": "y"}}),
                ("GET", "/api/v1/datasets/ds_missing/export", {}),
                ("DELETE", "/api/v1/datasets/ds_missing", {}),
                ("GET", "/api/v1/errors", {}),
            ]
            for method, path, kwargs in protected_requests:
                r_missing = client.request(method, path, **kwargs)  # type: ignore[arg-type]
                assert r_missing.status_code == 401, f"{method} {path} missing key -> {r_missing.status_code}"
                assert strong not in r_missing.text

                r_wrong = client.request(method, path, headers={"X-API-Key": wrong}, **kwargs)  # type: ignore[arg-type]
                assert r_wrong.status_code == 401, f"{method} {path} wrong key -> {r_wrong.status_code}"
                assert strong not in r_wrong.text
                assert wrong not in r_wrong.text

            hdr = {"X-API-Key": strong}
            created = client.post(
                "/api/v1/datasets/profile-json",
                headers=hdr,
                json={"filename": "sample.json", "records": [{"k": "a", "v": 1}]},
            )
            assert created.status_code == 201
            ds_id = created.json()["id"]
            assert client.delete(f"/api/v1/datasets/{ds_id}", headers=hdr).status_code == 200

            # Emit a structured log record carrying secrets in both msg and extra_data
            mp_logger.info(
                f"probe api_key={strong} Authorization: Bearer {bearer} https://api.telegram.org/bot{tg_tok}/getMe {raw_email}",
                extra={
                    "extra_data": {
                        "api_key": wrong,
                        "headers": {"x-api-key": strong, "authorization": f"Bearer {bearer}"},
                        "webhook_secret": "whsec_99887766554433221100aabbccdd",
                        "safe_field": "visible",
                    }
                },
            )
    finally:
        mp_logger.removeHandler(handler)

    log_blob = stream.getvalue()
    # Prove the handler actually captured real JSON output (not an empty false-confidence buffer)
    assert len(log_blob.strip().splitlines()) >= 10
    assert '"safe_field": "visible"' in log_blob
    for secret in (strong, wrong, tg_tok, bearer, raw_email, "whsec_99887766554433221100aabbccdd"):
        assert secret not in log_blob


def test_rate_limit_retry_after_recovery_eviction_and_proxy_trust() -> None:
    from fastapi.testclient import TestClient

    from marketpulse.app import create_app
    from marketpulse.config import Settings
    from marketpulse.rate_limit import TokenBucketRateLimiter

    # Bounded bucket eviction + idle-TTL pruning
    now = [1_700_000_000_000]
    limiter = TokenBucketRateLimiter(60, clock_ms=lambda: now[0], max_buckets=50, idle_ttl_sec=10.0)
    for i in range(500):
        limiter.allow(f"10.0.{i // 256}.{i % 256}")
        assert limiter.bucket_count <= 50
    now[0] += 11_000
    assert limiter.prune() == 50
    assert limiter.bucket_count == 0

    # Exact Retry-After & recovery after clock advance + X-Forwarded-For ignored by default
    strong = "K9mP2vQ8xL4nR7tW1yB5cF0hJ3dG6sA9eU2iO4pZ"
    rl_now = [1_700_000_000_000]
    rl_cfg = Settings(
        app_env="production",
        database_path=":memory:",
        api_key=strong,
        rate_limit_per_min=2,
        trust_proxy_headers=False,
    )
    from marketpulse.market_client import MockMarketClient

    with TestClient(create_app(rl_cfg, upstream_client=MockMarketClient(), clock_ms=lambda: rl_now[0])) as c:
        hdr = {"X-API-Key": strong}
        assert c.get("/api/v1/assets", headers={**hdr, "X-Forwarded-For": "1.1.1.1"}).status_code == 200
        assert c.get("/api/v1/assets", headers={**hdr, "X-Forwarded-For": "2.2.2.2"}).status_code == 200
        # Spoofed X-Forwarded-For MUST NOT bypass rate limit when trust_proxy_headers=False
        r429 = c.get("/api/v1/assets", headers={**hdr, "X-Forwarded-For": "3.3.3.3"})
        assert r429.status_code == 429
        retry_after = int(r429.headers["retry-after"])
        assert retry_after == 30
        assert r429.headers.get("x-content-type-options") == "nosniff"
        assert r429.json()["code"] == "RATE_LIMITED"

        # /health remains accessible
        assert c.get("/health").status_code == 200

        # Still blocked 1s before recovery, allowed exactly after Retry-After
        rl_now[0] += (retry_after - 1) * 1000
        assert c.get("/api/v1/assets", headers=hdr).status_code == 429
        rl_now[0] += 1000
        assert c.get("/api/v1/assets", headers=hdr).status_code == 200

    # When trust_proxy_headers=True and peer is trusted, distinct X-Forwarded-For get distinct buckets
    trust_cfg = Settings(
        app_env="production",
        database_path=":memory:",
        api_key=strong,
        rate_limit_per_min=1,
        trust_proxy_headers=True,
        trusted_proxy_hosts="127.0.0.1,::1",
    )
    with TestClient(
        create_app(trust_cfg, upstream_client=MockMarketClient(), clock_ms=lambda: rl_now[0]),
        client=("127.0.0.1", 50000),
    ) as tc:
        hdr = {"X-API-Key": strong}
        assert tc.get("/api/v1/assets", headers={**hdr, "X-Forwarded-For": "198.51.100.10"}).status_code == 200
        assert tc.get("/api/v1/assets", headers={**hdr, "X-Forwarded-For": "198.51.100.11"}).status_code == 200
        assert tc.get("/api/v1/assets", headers={**hdr, "X-Forwarded-For": "198.51.100.10"}).status_code == 429

    # Untrusted peer CANNOT spoof X-Forwarded-For even when trust_proxy_headers=True
    with TestClient(
        create_app(trust_cfg, upstream_client=MockMarketClient(), clock_ms=lambda: rl_now[0]),
        client=("203.0.113.5", 50000),
    ) as uc:
        hdr = {"X-API-Key": strong}
        assert uc.get("/api/v1/assets", headers={**hdr, "X-Forwarded-For": "198.51.100.10"}).status_code == 200
        assert uc.get("/api/v1/assets", headers={**hdr, "X-Forwarded-For": "198.51.100.11"}).status_code == 429


def test_profile_json_size_cap_and_provider_error_redaction() -> None:
    import json

    from fastapi.testclient import TestClient

    from marketpulse.app import create_app
    from marketpulse.config import Settings
    from marketpulse.market_client import BaseMarketClient, ProviderError, Quote

    secret = "mp_upstream_secret_8844221199776655"

    class LeakyFailingClient(BaseMarketClient):
        name = "leaky"
        is_demo = False

        async def fetch_quotes(self, symbols: list[str]) -> dict[str, Quote]:
            raise ProviderError(f"upstream failed with api_key={secret} for alice@secret.example")

        async def fetch_history(self, symbol: str, hours: int) -> list[tuple[int, float]]:
            raise ProviderError(f"history failed Authorization: Bearer {secret}")

    cfg = Settings(app_env="development", database_path=":memory:", max_profile_json_bytes=2048)
    app = create_app(cfg, upstream_client=LeakyFailingClient())
    with TestClient(app) as client:
        big = json.dumps({"filename": "big.json", "records": [{"pad": "x" * 3000}]}).encode("utf-8")
        r413 = client.post(
            "/api/v1/datasets/profile-json",
            content=big,
            headers={"Content-Type": "application/json"},
        )
        assert r413.status_code == 413
        assert r413.json()["code"] == "PAYLOAD_TOO_LARGE"

        # Chunked/streaming request without Content-Length also gets 413
        def _gen() -> object:
            for i in range(0, len(big), 512):
                yield big[i : i + 512]

        r413_stream = client.post(
            "/api/v1/datasets/profile-json",
            content=_gen(),
            headers={"Content-Type": "application/json"},
        )
        assert r413_stream.status_code == 413

        # ProviderError containing secret must not leak in HTTP response OR persisted error table
        r503 = client.get("/api/v1/quotes?symbols=BTC")
        assert r503.status_code == 503
        assert secret not in r503.text
        assert "alice@secret.example" not in r503.text
        errs = client.get("/api/v1/errors").json()["errors"]
        assert len(errs) >= 1
        assert secret not in json.dumps(errs)
        assert "alice@secret.example" not in json.dumps(errs)

