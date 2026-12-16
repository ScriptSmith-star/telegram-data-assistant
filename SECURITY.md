# Security Policy

## Supported Versions

| Component | Role | Version | Supported |
| --- | --- | --- | --- |
| Telegram Data Assistant | Core project | `1.0.x` | Yes |
| MarketPulse API | Companion module (`projects/marketpulse-api/`) | `1.0.x` | Yes |
| LedgerClean ETL | Companion module (`projects/ledgerclean-etl/`) | `1.0.x` | Yes |

> **Scope note:** `MarketPulse API` and `LedgerClean ETL` are companion Python modules stored in this repository alongside the core bot. They are not independently approved standalone production services without their own deployment review.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.
Instead, use GitHub **Private Vulnerability Reporting** (Security → Advisories → Report a vulnerability) on `ScriptSmith-star/telegram-data-assistant`.

Include:
- Affected component and file/endpoint/command
- Steps to reproduce or proof of concept (with synthetic data only)
- Estimated impact and suggested fix (if known)

Target response times: acknowledgement within **48 hours**, remediation plan within **7 days**.

## Built-In Security Controls

- **Fail-Closed Staging & Production Defaults:**
  - **Telegram Data Assistant:** When `NODE_ENV` is `staging` or `production`, `BOT_TOKEN` and `OWNER_TELEGRAM_ID` are required (placeholders, low-entropy values, and the default simulator ID `100000001` are rejected), `DEMO_MODE` defaults to `false` (`true` rejected), `PROVIDER` defaults to `live` (`mock` rejected), and the offline simulator refuses to start.
  - **MarketPulse API:** When `APP_ENV` is `staging` or `production`, `API_KEY` is required (≥ 32 chars, ≥ 8 distinct characters, placeholders rejected), `PROVIDER` defaults to `live` (`mock` rejected — never silently falls back to `mock`), and `/docs`, `/redoc`, and `/openapi.json` are disabled unless `ENABLE_DOCS=true`. Only `GET /health` is unauthenticated; `/metrics` and all 14 `/api/v1/*` routes (`GET`, `POST`, `DELETE`) require `X-API-Key`.
  - **LedgerClean ETL:** No hardcoded salt exists in source code. When `LEDGERCLEAN_ENV` is `staging` or `production`, `LEDGERCLEAN_PII_SALT` is required (≥ 32 chars, ≥ 8 distinct characters, placeholders rejected). Passing `--pii-salt` on the CLI is rejected to avoid exposing secrets in process listings (`ps` / `/proc`); supply the salt via `LEDGERCLEAN_PII_SALT` or `--pii-salt-file`. In `development`, an unset salt uses a random ephemeral per-run salt (warning emitted to stderr).
- **Secrets & PII Redaction Across Logs and Persisted Records:**
  - **Telegram Data Assistant (`src/redact.ts`, `src/logger.ts`, `src/services/events.ts`, `src/bot/middleware/errorBoundary.ts`):** Pino `redact.paths`, custom `err` serializer, and recursive log/message redaction scrub Telegram bot tokens (including embedded `https://api.telegram.org/(file/)?bot<TOKEN>` URLs), `Authorization` (`Bearer`/`Basic`), API keys, `webhookSecret`, `sessionSecret`, cookies, passwords, PII salts, raw emails (preserving masked `a***e@e***.com`), card-like numbers (`[3-6]`, 13–19 digits), and separated phone numbers (preserving ISO dates) before emitting logs, writing SQLite `events`, or enqueueing owner error alerts.
  - **MarketPulse API (`marketpulse/logging_utils.py`, `marketpulse/app.py`):** `JsonFormatter` redacts log messages, formatted tracebacks, and recursive `extra_data` fields (including nested sensitive keys and URLs). `ProviderError` and `AppError` messages persisted to SQLite are redacted before storage.
  - **LedgerClean ETL (`ledgerclean/transform.py`, `ledgerclean/warehouse.py`, `ledgerclean/fx.py`):** `etl_runs.error_message` is scrubbed of secrets and raw PII before storage; query parameters and credentials are stripped from remote `fx_source` labels. `verify_integrity()` scans `fact_orders`, `dim_customers`, `dim_products`, `quarantine_rows`, and `etl_runs` for unmasked emails, card-like numbers, separated/leading-zero compact phones, and IPv4 addresses.
- **Webhook, Proxy & Auth Verification:** Telegram webhooks require `https://` in `staging`/`production` (rejecting `*.example.com` and `/health` collisions) and a `WEBHOOK_SECRET` matching `[A-Za-z0-9_-]{32,256}` (no placeholders), verified with `crypto.timingSafeEqual`. Oversized webhook payloads (`> 2 MB`, declared `Content-Length` or chunked) receive HTTP `413` with safe `Connection: close` shutdown instead of resetting the socket; malformed request URLs return HTTP `400`. MarketPulse `X-API-Key` uses `hmac.compare_digest`, and `X-Forwarded-For` / `X-Real-IP` headers are **ignored by default** unless `TRUST_PROXY_HEADERS=true` and the direct peer IP matches `TRUSTED_PROXY_HOSTS` (with matching Uvicorn `proxy_headers` / `forwarded_allow_ips`).
- **CSV Formula Injection (CWE-1236):** All three CSV exporters neutralize non-numeric strings starting with `=`, `+`, `-`, `@`, `\t`, or `\r`.
- **PII Protection & Pseudonymization:** LedgerClean ETL masks emails (`s***r@n***.example`) and stores salted SHA-256 `customer_hash` values in `dim_customers` / `fact_orders`. This is deterministic **pseudonymization**, not full anonymization; protect and plan rotations for `LEDGERCLEAN_PII_SALT`. Quarantined rows persist **only** allowlisted non-PII diagnostic fields plus scrubbed notes/reasons and masked/pseudonymized valid emails (raw PII columns, malformed emails, and verbatim malformed JSONL lines are never stored), with a validated retention TTL (1–3650 days, default 30 days). Migration `003_backfill_quarantine_expiry.sql` backfills legacy `NULL` `expires_at_ms` rows (30 days from `created_at_ms`), and `ledgerclean purge-quarantine` deletes expired rows (with `--include-unbounded` for manually inserted `NULL` rows). Raw CSV uploads in the bot are never persisted to disk.
- **Single-Instance, Transactional Migrations & Atomic Recovery:** The bot acquires an atomic `<DATABASE_PATH>.lock` PID file at startup (with `try/finally` fd close) and provides WAL-safe, single-file atomic backup/verify/restore via `npm run backup` (writes to a temporary file, checkpoints WAL to `DELETE` journal mode, verifies `integrity_check` + `foreign_key_check`, and atomically renames so existing valid backups are never destroyed on failure). LedgerClean runs each SQL migration inside an explicit `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` transaction without `executescript()`'s implicit commit.
- **Input & Resource Limits:** Strict size limits (1 MB bot CSV, 2 MB bot webhook, 2 MB API CSV upload, 5 MB API `profile-json` body returning `413`, 25 MB per LedgerClean input file), binary/UTF-8 checks, row caps, filename sanitization, HTTP(S)-only FX URL scheme validation, and bounded/evicting in-memory token-bucket rate limiters (with idle-TTL + LRU eviction, exact `Retry-After`, and `429` responses).
- **Supply Chain & CI Pinning:** GitHub Actions workflows pin third-party actions to immutable commit SHAs. Automated dependency auditing runs `npm audit` and `pip-audit --vulnerability-service pypi` alongside `scripts/security-check.py` (which verifies no secrets, no legacy dev salt, and no deprecated Node base images across all Dockerfiles).
- **Least-Privilege Containers:** All three Dockerfiles execute under a dedicated non-root `USER` (bot on `node:24-alpine`, Python companion modules on `python:3.11-slim`).
- **Error Handling:** Users receive friendly messages with reference IDs (`ERR-XXXXXX` / `MP-XXXXXX`); stack traces are never exposed externally.
