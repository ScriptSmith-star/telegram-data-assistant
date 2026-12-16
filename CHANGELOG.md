# Changelog

All notable changes to this repository follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Security & Hardening (PR #1 — Hardening Passes 1 & 2)
- **Telegram Data Assistant (Core Bot):**
  - Enforced fail-closed validation in **both** `NODE_ENV=staging` and `NODE_ENV=production` (mandatory non-placeholder/high-entropy `BOT_TOKEN` and `OWNER_TELEGRAM_ID != 100000001`, `PROVIDER=live` default / `mock` rejected, `DEMO_MODE=false` default / `true` rejected, offline simulator blocked, `https://` webhook URL rejecting `*.example.com` and `/health` collisions, `WEBHOOK_SECRET` `[A-Za-z0-9_-]{32,256}`).
  - Upgraded to **Node 24** (`engines.node >=24.0.0`, `Dockerfile` `node:24-alpine`, `better-sqlite3@^13.2.0`, `@types/node@^24.19.5`).
  - Fixed webhook oversized body handling (`> 2 MB`, both `Content-Length` and chunked transfer encoding) to flush HTTP `413` cleanly with `Connection: close` instead of triggering `ECONNRESET`; added safe URL parsing returning HTTP `400` on malformed targets.
  - Added unified secret & PII redaction (`src/redact.ts`) wired into Pino (`src/logger.ts`), persisted SQLite events (`src/services/events.ts`), `errorBoundary.ts` owner alerts, fatal startup errors, and Telegram file-download errors (including embedded `api.telegram.org/(file/)?bot<TOKEN>` URLs, `Bearer`/`Basic`, API keys, webhook/session secrets, cookies, passwords, PII salts, emails, cards, and phones).
  - Bounded in-memory `lastNoticeAt` (`auth.ts`) and rate-limit `buckets` (`rateLimit.ts`) maps with eviction.
  - Made `scripts/sqlite-backup.ts` **atomic** (temp file + WAL checkpoint to `DELETE` journal mode + `integrity_check` & `foreign_key_check` + atomic rename, preserving any prior valid backup on failure) and added a `restore` command with active-lock guard; wrapped `fs.closeSync` in `try/finally` in `src/db/lock.ts`.
- **MarketPulse API (Companion Module):**
  - Made `PROVIDER` default to `live` in `APP_ENV=staging` and `APP_ENV=production` (and rejected `PROVIDER=mock` in strict envs; `Dockerfile` sets `PROVIDER=live`).
  - Enforced mandatory strong `API_KEY` (≥ 32 chars, ≥ 8 distinct chars, placeholders rejected) in `staging`/`production`, disabling `/docs`, `/redoc`, and `/openapi.json` by default unless `ENABLE_DOCS=true`.
  - Redacted `JsonFormatter` `extra_data` (recursively) plus `ProviderError`/`AppError` messages stored in SQLite; replaced the false-confidence root `caplog` test with a direct `StreamHandler` attached to `logging.getLogger("marketpulse")`.
  - Upgraded `TokenBucketRateLimiter` to bounded `OrderedDict` with idle-TTL & LRU eviction; added explicit opt-in proxy-header trust (`TRUST_PROXY_HEADERS=false` by default, `TRUSTED_PROXY_HOSTS` IP/CIDR allowlist, matched in Uvicorn `__main__.py`); added streaming byte cap (`MAX_PROFILE_JSON_BYTES`, default 5 MB, HTTP `413`) on `POST /api/v1/datasets/profile-json`.
- **LedgerClean ETL (Companion Module):**
  - Removed hardcoded legacy dev salt; enforced strong `LEDGERCLEAN_PII_SALT` in `staging`/`production` (ephemeral random salt in `development` with warning); disabled `--pii-salt` CLI flag to prevent process-argument exposure (use `LEDGERCLEAN_PII_SALT` or `--pii-salt-file`).
  - Added sanitized quarantine payload (allowlisted non-PII diagnostic fields, no raw PII or verbatim malformed JSONL lines) with validated retention TTL (`1–3650` days, explicit exit 2 on invalid env/flag), migration `002_quarantine_retention.sql`, and migration `003_backfill_quarantine_expiry.sql` backfilling legacy `NULL` `expires_at_ms` rows (plus `--include-unbounded` in `purge-quarantine`).
  - Replaced `executescript()` in `Warehouse.migrate()` with explicit `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` per-statement execution for atomic DDL rollback; added `DEFAULT_MAX_FILE_BYTES` (25 MB) cap in `extract.py`; scrubbed `etl_runs.error_message` and `fx_source` query strings; expanded `verify_integrity()` to scan `dim_products` and `etl_runs`; added IPv4 and leading-zero compact phone detection/scrubbing.
  - Added `X-API-Key` header (`LEDGERCLEAN_FX_API_KEY`), HTTP(S)-only scheme validation, and explicit `--fx-fallback` flag (accurate docstring matching fail-loud default) in `fx.py`.
- **CI, Verification & Docs:**
  - Pinned all 5 GitHub Actions in `.github/workflows/ci.yml` to immutable commit SHAs; added `staging` fail-closed checks, SQLite backup/restore CLI checks, and `pip-audit --vulnerability-service pypi`.
  - Updated `scripts/integration-check.py` to dynamically extract all valid/malformed email tokens and raw email-column values from sample inputs (`22` tokens verified, `0` leaked across exports and SQLite tables), and updated `scripts/security-check.py` to check all Dockerfiles for deprecated Node base images.
  - Fixed `Makefile` `.venv` tool path resolution, added `pythonpath = ["."]` to both Python `pyproject.toml` files, aligned all bilingual docs & `SECURITY.md` with companion-module framing, pseudonymization terminology, accurate test counts (**128 unit/integration + 8/8 smoke**), and regenerated demo media.
  - Polished command input validation and demo parity: allowed unknown users to run `/help` (matching `PUBLIC_COMMANDS` and `messages.help(null)` without exposing internal commands; blocked users remain denied), rejected unknown `/digest <option>` subcommands with usage guidance, handled missing/invalid/overflowing `/alert delete` IDs cleanly, truncated echoed unknown symbols in `/price` to 32 chars, aligned `docs/DEMO_SCRIPT.fa.md` (added missing `/as 222222222 Sara` before `/report today`, updated `/simulate` & `/jobs` notes, aligned companion-module framing), and updated `scripts/render_demo_media.py` / `welcome.png` to show the real inline approval click and `/removeuser` instead of non-existent `/approve` and `/revoke`.

## [1.1.0] - 2026-12-15

### Added
- **Project 2 — MarketPulse API** (`projects/marketpulse-api/`): standalone Python 3.11+ FastAPI + Pydantic v2 + SQLite WAL + httpx service with resilient market/FX client, time-series analytics, Pearson correlation matrix, CSV/JSON profiler, group-by aggregations, optional `X-API-Key`, token-bucket rate limiter, structured JSON logs, security headers, Dockerfile, offline demo, and 26 pytest tests (`ruff` + `mypy --strict`).
- **Project 3 — LedgerClean ETL** (`projects/ledgerclean-etl/`): standalone Python 3.11+ CLI ETL pipeline with CSV/TSV/JSON/JSONL extraction, schema-alias mapping, EU/US money & ISO/DMY/MDY date normalization, multi-currency FX conversion, salted SHA-256 PII masking/hashing, SHA-256 file watermarks, `quarantine_rows` dead-letter table, SQLite star schema, standalone HTML (inline SVG) / Markdown / CSV / JSON reports, messy sample datasets, Dockerfile, and 20 pytest tests (`ruff` + `mypy --strict`).
- **Demo Media Pipeline** (`scripts/render_demo_media.py`): 5 HD (`1280×720`) screenshots in `docs/screenshots/`, 33s H.264 MP4 walkthrough (`docs/demo/telegram-data-assistant-demo.mp4`), and compact preview GIF (`docs/demo/demo-preview.gif`) rendered from live executed outputs.
- **Unified Tooling & CI:** `scripts/verify-all.sh`, `scripts/integration-check.py` (ETL → API → Bot), `scripts/security-check.py`, `Makefile`, `.github/workflows/ci.yml`, `dependabot.yml`, issue/PR templates, `LICENSE`, `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `.editorconfig`.
- **Bilingual Portfolio Docs:** `README.fa.md`, `docs/PORTFOLIO_OVERVIEW.fa.md`, `docs/DEMO_SCRIPT.fa.md`, `docs/SCOPE_AND_ESTIMATES.fa.md`, `docs/TECHNICAL_PROPOSAL.fa.md`, `docs/QUALITY_AND_SECURITY_CHECKLIST.fa.md`.

### Security & Fixed
- Upgraded `zod` (`^4.6.7`), `csv-parse` (`^7.0.3`), and `vitest` (`^5.1.2`) — reduced `npm audit` vulnerabilities from 5 to **0**.
- Added CWE-1236 spreadsheet formula-injection neutralization across all three CSV exporters.
- Renamed region `NA` → `NAMER` in `samples/sales.csv` to avoid false-positive missing-value classification alongside standard `na` tokens.
- Corrected currency count wording in `README.md` (`8 crypto + 10 fiat = 18 assets`).

## [1.0.0] - 2026-12-15

### Added
- **Project 1 — Telegram Data Assistant:** Node 20+ TypeScript (strict ESM), `grammy`, `better-sqlite3` (WAL, 11 tables), default-deny RBAC, resilient market/FX provider, exact-once alerts & outbox, daily digest, CSV/TSV auto-profiler, `GET /health` + verified webhook server, offline REPL simulator (`src/simulate.ts`), 8-step E2E smoke test (`scripts/smoke.ts`), Dockerfile + docker-compose, and 58 Vitest tests.
