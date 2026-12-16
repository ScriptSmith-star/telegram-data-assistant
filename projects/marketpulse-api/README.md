# MarketPulse API

A **Python 3.11+ / FastAPI / Pydantic v2 / SQLite (WAL)** REST service for resilient market/FX quotes, time-series analytics, and CSV/JSON dataset profiling.

> **Companion module note:** `projects/marketpulse-api/` is a **companion Python module** included in the `telegram-data-assistant` repository (sharing the same 18-asset contract and cross-module integration pipeline). It is **not** an independently approved standalone production service without its own deployment review.

Works **100% offline with zero configuration** in `APP_ENV=development` (default `PROVIDER=mock`), and **fails closed** in `APP_ENV=staging` and `APP_ENV=production` (default `PROVIDER=live`, `PROVIDER=mock` rejected, strong `API_KEY` required, `/docs` disabled by default).

## Key Features

- **Resilient Market & FX Feed:** 18 supported assets (8 crypto + 10 fiat), USD cross-rate conversion, 30s TTL cache, in-flight request coalescing, exponential backoff retries (honoring `Retry-After`), circuit breaker (5 failures → 60s cooldown), and stale SQLite snapshot fallback.
- **Time-Series Analytics:** Returns, volatility, max drawdown, SMA-5, EMA-5, trend classification (`bullish` / `bearish` / `neutral`), and cross-asset Pearson correlation matrix.
- **CSV / JSON Data Profiler:** Binary/UTF-8 validation, BOM stripping, delimiter sniffing (`, ; \t |`), US/EU decimal & date parsing, quartiles/percentiles/IQR & 3σ outliers, group-by aggregations, streaming byte cap on `POST /api/v1/datasets/profile-json` (`MAX_PROFILE_JSON_BYTES`, default 5 MB, returns HTTP `413`), and **CWE-1236 formula-injection-safe** CSV export.
- **Strict Staging/Production Hygiene:**
  - `API_KEY` (`hmac.compare_digest`, ≥ 32 chars, ≥ 8 distinct characters, placeholders rejected) is **required** when `APP_ENV` is `staging` or `production` (optional in `development` with a warning).
  - `PROVIDER` defaults to **`live`** in `staging` and `production` (`PROVIDER=mock` is rejected — never silently falls back to `mock`).
  - Interactive `/docs`, `/redoc`, and `/openapi.json` are disabled by default in `staging`/`production` unless `ENABLE_DOCS=true`.
  - Bounded in-memory per-IP token-bucket rate limiter (`RATE_LIMIT_MAX_BUCKETS`, `RATE_LIMIT_IDLE_TTL_SEC`, LRU + idle-TTL eviction, exact integer `Retry-After`, `429`). Forwarded headers (`X-Forwarded-For` / `X-Real-IP`) are **ignored by default** unless `TRUST_PROXY_HEADERS=true` and the direct peer matches `TRUSTED_PROXY_HOSTS`.
  - Structured JSON logs with recursive `extra_data`, message, and traceback secret/PII redaction; redacted persisted `ProviderError` messages; `X-Request-ID` validation; security headers (`nosniff`, `DENY`, `no-referrer`, `no-store`); uniform error responses (`MP-XXXXXX`) with zero traceback leakage.
- **Persistence:** SQLite WAL with plain-SQL migrations (`migrations/001_initial.sql`).

## Quickstart (Offline, Zero Config)

```bash
cd projects/marketpulse-api
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-dev.txt

# Run the self-contained offline ASGI demo (no server port needed)
PYTHONPATH=. python scripts/demo.py

# Or start the live HTTP server + interactive Swagger docs at /docs (development mode)
PYTHONPATH=. python -m marketpulse
```

## Main Endpoints

| Method | Path | Auth (`X-API-Key` when `API_KEY` set) | Description |
| --- | --- | :---: | --- |
| `GET` | `/health` | Public | DB health, uptime, provider circuit state (`200` / `503`), `auth_enabled` |
| `GET` | `/metrics` | Required | Request counters, dataset count, cache hit rate |
| `GET` | `/api/v1/assets` | Required | Supported 18 crypto/fiat assets |
| `GET` | `/api/v1/quotes?symbols=BTC,EUR` | Required | Latest quotes (cached & persisted) |
| `POST` | `/api/v1/convert` | Required | Cross-rate conversion (`{ amount, from, to }`) |
| `POST` | `/api/v1/snapshots/ingest` | Required | Idempotent bulk snapshot ingestion |
| `GET` | `/api/v1/analytics/{symbol}?window=24h\|7d` | Required | Window stats, drawdown, SMA/EMA, trend |
| `GET` | `/api/v1/analytics/correlation?symbols=BTC,ETH` | Required | Pearson correlation matrix |
| `POST` | `/api/v1/datasets/upload` | Required | Multipart CSV/TSV upload (≤2 MB) & profiling |
| `POST` | `/api/v1/datasets/profile-json` | Required | Profile an array of JSON objects (≤5 MB body, `413` if exceeded) |
| `GET` | `/api/v1/datasets` | Required | Paginated dataset list |
| `GET` | `/api/v1/datasets/{id}` | Required | Full column profile & insights |
| `POST` | `/api/v1/datasets/{id}/aggregate` | Required | Group-by (`count`, `sum`, `mean`, `min`, `max`, `median`) |
| `GET` | `/api/v1/datasets/{id}/export?format=csv\|json` | Required | Safe CSV or JSON summary export |
| `DELETE` | `/api/v1/datasets/{id}` | Required | Delete dataset & cascade rows |
| `GET` | `/api/v1/errors` | Required | Recent persisted error events (redacted) |

## Quality Checks

```bash
cd projects/marketpulse-api
ruff check .
mypy marketpulse tests
PYTHONPATH=. pytest -v
```

*(Note: `pyproject.toml` also sets `pythonpath = ["."]`, so `pytest -v` works directly when invoked inside `projects/marketpulse-api/`.)*

## Docker

The container image sets `APP_ENV=production` and `PROVIDER=live` by default, so you **must** supply a strong `API_KEY` (≥ 32 random chars):

```bash
docker build -t marketpulse-api .
API_KEY="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
docker run --rm -p 8000:8000 \
  -e API_KEY="$API_KEY" \
  -v mp_data:/app/data \
  marketpulse-api
```

For an offline container test with the deterministic mock provider, override `-e APP_ENV=development -e PROVIDER=mock`.
