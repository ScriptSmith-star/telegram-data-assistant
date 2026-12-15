# Changelog

All notable changes to this repository follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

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
