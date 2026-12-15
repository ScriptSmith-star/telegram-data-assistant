# Security Policy

## Supported Versions

| Project | Version | Supported |
| --- | --- | --- |
| Telegram Data Assistant | `1.0.x` | Yes |
| MarketPulse API | `1.0.x` | Yes |
| LedgerClean ETL | `1.0.x` | Yes |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.
Instead, use GitHub **Private Vulnerability Reporting** (Security → Advisories → Report a vulnerability) on `ScriptSmith-star/telegram-data-assistant`.

Include:
- Affected project and file/endpoint/command
- Steps to reproduce or proof of concept (with synthetic data only)
- Estimated impact and suggested fix (if known)

Target response times: acknowledgement within **48 hours**, remediation plan within **7 days**.

## Built-In Security Controls

- **Fail-Closed Production Defaults:**
  - **Telegram Data Assistant:** When `NODE_ENV=production`, `BOT_TOKEN` and `OWNER_TELEGRAM_ID` are required (placeholders and the default simulator ID `100000001` are rejected), `DEMO_MODE` defaults to `false` (`true` rejected), `PROVIDER` defaults to `live` (`mock` rejected), and the offline simulator refuses to start.
  - **MarketPulse API:** When `APP_ENV` is `staging` or `production`, `API_KEY` is required (≥ 32 chars, ≥ 8 distinct characters, placeholders rejected) and `/docs`, `/redoc`, and `/openapi.json` are disabled unless `ENABLE_DOCS=true`. Only `GET /health` is unauthenticated; `/metrics` and all `/api/v1/*` routes require `X-API-Key`.
  - **LedgerClean ETL:** No hardcoded salt exists in source code. When `LEDGERCLEAN_ENV` is `staging` or `production`, `LEDGERCLEAN_PII_SALT` is required (≥ 32 chars, ≥ 8 distinct characters, placeholders rejected). In `development`, an unset salt uses a random ephemeral per-run salt (warning emitted to stderr).
- **Secrets Hygiene:** No secrets or `.env` files in Git; automated checks via `python scripts/security-check.py`. Logs redact bot tokens, API keys, and `Authorization` headers.
- **Webhook & Auth Verification:** Telegram webhooks require `https://` in production and a `WEBHOOK_SECRET` of ≥ 32 bytes matching `[A-Za-z0-9_-]{32,256}` (no placeholders), verified with `crypto.timingSafeEqual` (2 MB max body, `x-content-type-options: nosniff`). MarketPulse `X-API-Key` uses `hmac.compare_digest`.
- **CSV Formula Injection (CWE-1236):** All three CSV exporters neutralize non-numeric strings starting with `=`, `+`, `-`, `@`, `\t`, or `\r`.
- **PII Protection & Pseudonymization:** LedgerClean ETL masks emails (`s***r@n***.example`) and stores salted SHA-256 `customer_hash` values in `dim_customers` / `fact_orders`. This is deterministic **pseudonymization**, not full anonymization; protect and plan rotations for `LEDGERCLEAN_PII_SALT`. Quarantined rows persist **only** allowlisted non-PII diagnostic fields plus scrubbed notes/reasons and masked/pseudonymized valid emails (raw PII columns, malformed emails, and verbatim malformed JSONL lines are never stored), with a configurable retention TTL (default 30 days, purged via `ledgerclean purge-quarantine`). Raw CSV uploads in the bot are never persisted to disk.
- **Single-Instance & Recovery:** The bot acquires an atomic `<DATABASE_PATH>.lock` PID file at startup (preventing accidental concurrent SQLite writers or duplicate polling loops) and provides online WAL-safe backups via `npm run backup`.
- **Input & Resource Limits:** Strict file size limits (1 MB bot / 2 MB API), binary/UTF-8 checks, row caps (100k), filename sanitization, and per-IP token-bucket rate limiting (`429` + `Retry-After`).
- **Least-Privilege Containers:** All three Dockerfiles execute under a dedicated non-root `USER` (bot on `node:24-alpine`, Python services on `python:3.11-slim`).
- **Error Handling:** Users receive friendly messages with reference IDs (`ERR-XXXXXX` / `MP-XXXXXX`); stack traces are never exposed externally.
