# MarketPulse API

A standalone **Python 3.11+ / FastAPI / Pydantic v2 / SQLite (WAL)** REST service for resilient market/FX quotes, time-series analytics, and CSV/JSON dataset profiling.

Works **100% offline with zero configuration** using the deterministic mock provider, or switches to live CoinGecko + open.er-api feeds via `PROVIDER=live`.

## Key Features

- **Resilient Market & FX Feed:** 18 supported assets (8 crypto + 10 fiat), USD cross-rate conversion, 30s TTL cache, in-flight request coalescing, exponential backoff retries (honoring `Retry-After`), circuit breaker (5 failures → 60s cooldown), and stale SQLite snapshot fallback.
- **Time-Series Analytics:** Returns, volatility, max drawdown, SMA-5, EMA-5, trend classification (`bullish` / `bearish` / `neutral`), and cross-asset Pearson correlation matrix.
- **CSV / JSON Data Profiler:** Binary/UTF-8 validation, BOM stripping, delimiter sniffing (`, ; \t |`), US/EU decimal & date parsing, quartiles/percentiles/IQR & 3σ outliers, group-by aggregations, and **CWE-1236 formula-injection-safe** CSV export.
- **Production Hygiene:** Mandatory strong `X-API-Key` auth (`hmac.compare_digest`, ≥ 32 random chars, placeholder/entropy checks) when `APP_ENV` is `staging` or `production` (startup fails closed otherwise; optional in `development` with a warning). Interactive `/docs`, `/redoc`, and `/openapi.json` are disabled by default in `staging`/`production` unless `ENABLE_DOCS=true`. Includes per-IP token-bucket rate limiting (`429` + `Retry-After`), `X-Request-ID` tracing, structured JSON logs with secret redaction, security headers (`nosniff`, `DENY`, `no-referrer`), and uniform error responses (`MP-XXXXXX`) with zero traceback leakage.
- **Persistence:** SQLite WAL with plain-SQL migrations (`migrations/001_initial.sql`).

## Quickstart (Offline, Zero Config)

```bash
cd projects/marketpulse-api
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-dev.txt

# Run the self-contained offline ASGI demo (no server port needed)
python scripts/demo.py

# Or start the live HTTP server + interactive Swagger docs at /docs
python -m marketpulse
```

## Main Endpoints

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | DB health, uptime, provider circuit state (`200` / `503`) |
| `GET` | `/metrics` | Request counters, dataset count, cache hit rate |
| `GET` | `/api/v1/assets` | Supported 18 crypto/fiat assets |
| `GET` | `/api/v1/quotes?symbols=BTC,EUR` | Latest quotes (cached & persisted) |
| `POST` | `/api/v1/convert` | Cross-rate conversion (`{ amount, from, to }`) |
| `POST` | `/api/v1/snapshots/ingest` | Idempotent bulk snapshot ingestion |
| `GET` | `/api/v1/analytics/{symbol}?window=24h\|7d` | Window stats, drawdown, SMA/EMA, trend |
| `GET` | `/api/v1/analytics/correlation?symbols=BTC,ETH` | Pearson correlation matrix |
| `POST` | `/api/v1/datasets/upload` | Multipart CSV/TSV upload (≤2 MB) & profiling |
| `POST` | `/api/v1/datasets/profile-json` | Profile an array of JSON objects |
| `GET` | `/api/v1/datasets` | Paginated dataset list |
| `GET` | `/api/v1/datasets/{id}` | Full column profile & insights |
| `POST` | `/api/v1/datasets/{id}/aggregate` | Group-by (`count`, `sum`, `mean`, `min`, `max`, `median`) |
| `GET` | `/api/v1/datasets/{id}/export?format=csv\|json` | Safe CSV or JSON summary export |
| `DELETE` | `/api/v1/datasets/{id}` | Delete dataset & cascade rows |
| `GET` | `/api/v1/errors` | Recent persisted error events |

## Quality Checks

```bash
ruff check .
mypy marketpulse
pytest -v
```

## Docker

```bash
docker build -t marketpulse-api .
docker run --rm -p 8000:8000 -v mp_data:/app/data marketpulse-api
```
