# LedgerClean ETL

A **Python 3.11+** idempotent multi-currency ETL pipeline that ingests messy regional sales files (CSV/TSV/JSON/JSONL), validates & normalizes them with **Pydantic v2**, protects customer PII, quarantines corrupt rows, loads a **SQLite (WAL) star schema**, and renders self-contained **HTML (inline SVG), Markdown, CSV, and JSON** reports.

> **Companion module note:** `projects/ledgerclean-etl/` is a **companion Python module** included in the `telegram-data-assistant` repository (sharing the same FX/asset contract and cross-module integration pipeline). It is **not** an independently approved standalone production service without its own deployment review.

Works **100% offline with zero configuration** in `development` using bundled deterministic FX rates and messy sample files (`samples/`).

## Key Features

- **Multi-Format Extraction:** CSV, TSV, JSON, and JSONL with UTF-8 BOM stripping, automatic delimiter sniffing (`, ; \t |`), per-file byte limit (`--max-file-bytes`, default **25 MiB**), and schema-alias mapping (`orderId` → `order_id`, `cust_email` → `customer_email`, `total_amount` → `amount`, etc.).
- **Normalization & Validation:** EU (`2.400,00`) and US (`$1,098.00`) numeric parsing, ISO/DMY/MDY date resolution, multi-currency FX conversion to USD (offline table by default; live `open.er-api.com` or companion `MarketPulse API` via `--fx-url` with HTTP(S)-only scheme validation and `LEDGERCLEAN_FX_API_KEY` sent as `X-API-Key`). Remote FX fetches **fail loud** on error unless `--fx-fallback` is explicitly passed.
- **Idempotency & Deduplication:** SHA-256 `file_watermarks` skip unchanged files on re-runs, while primary-key `order_id` deduplicates both in-file and cross-file duplicates.
- **Transactional Migrations & Quarantine Retention:**
  - Each SQL migration (`001_initial.sql`, `002_quarantine_retention.sql`, `003_backfill_quarantine_expiry.sql`) executes statement-by-statement inside an explicit `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` transaction (never `executescript()`'s implicit commit).
  - Corrupt rows are written to `quarantine_rows` with `reason_code`, scrubbed `reason_detail`, an **allowlisted, PII-redacted JSON payload** (no raw emails, phones, cards, names, addresses, or verbatim malformed JSONL lines), and an `expires_at_ms` timestamp (default **30 days**, validated `1–3650` days; invalid values exit `2` instead of falling back silently).
  - Migration `003` backfills legacy pre-retention rows (`expires_at_ms IS NULL`) to `created_at_ms + 30 days`.
  - Run `python -m ledgerclean purge-quarantine --db ...` on a schedule (cron/systemd/Kubernetes CronJob) to delete expired rows; pass `--include-unbounded` to also purge any manually inserted `NULL` `expires_at_ms` rows older than 30 days, or `--older-than-days N` to delete by creation age.
- **Privacy & Security (Pseudonymization, Not Full Anonymization):** Customer emails are masked (`s***r@n***.example`) and paired with a salted SHA-256 `customer_hash` in `dim_customers` / `fact_orders`. Because salted SHA-256 is deterministic, this provides **pseudonymization** rather than irreversible anonymization. All exported CSV cells are neutralized against **CWE-1236 formula injection**. `etl_runs.error_message` is scrubbed of secrets and PII before storage, and `verify` scans `fact_orders`, `dim_customers`, `dim_products`, `quarantine_rows`, and `etl_runs` for emails, card-like numbers, separated/leading-zero compact phones, and IPv4 addresses.
- **Strict Salt Management (No CLI Argument Exposure):** No hardcoded salt exists in source code. Passing `--pii-salt` on the CLI is **disabled** (exit `2`) to prevent leaking secrets in process listings (`ps` / `/proc`). Supply the salt via `LEDGERCLEAN_PII_SALT` or `--pii-salt-file <path>`. In `staging` / `production` (`LEDGERCLEAN_ENV`), the salt is **required**, must be **≥ 32 characters**, and rejects placeholder/low-entropy values. Generate one with:
  ```bash
  python3 -c "import secrets; print(secrets.token_hex(32))"
  ```
  *Rotation note:* Rotating `LEDGERCLEAN_PII_SALT` changes newly generated `customer_hash` values. To preserve customer linkage across a rotation, perform a controlled backfill from the source files (or record the salt version per run) before retiring the old salt.
- **Star Schema:** `dim_customers`, `dim_dates`, `dim_products`, `fact_orders`, plus audit tables `etl_runs`, `file_watermarks`, and `quarantine_rows`.
- **Self-Contained Reporting:** Generates `report.html` (embedded responsive inline SVG charts — no external CDN), `report.md`, `clean_orders.csv`, `quarantine_rows.csv`, and `summary.json`.

## Quickstart (Offline, Zero Config)

```bash
cd projects/ledgerclean-etl
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-dev.txt

# 1. Ingest the 3 bundled messy sample files (EMEA, NA, APAC)
PYTHONPATH=. python -m ledgerclean ingest --input samples --db ./data/warehouse.db

# 2. Re-run to verify idempotency (all 3 files skipped)
PYTHONPATH=. python -m ledgerclean ingest --input samples --db ./data/warehouse.db

# 3. Generate self-contained reports
PYTHONPATH=. python -m ledgerclean report --db ./data/warehouse.db --out ./out

# 4. Inspect runs, quarantine, purge expired rows, and verify integrity
PYTHONPATH=. python -m ledgerclean runs --db ./data/warehouse.db
PYTHONPATH=. python -m ledgerclean quarantine --db ./data/warehouse.db
PYTHONPATH=. python -m ledgerclean purge-quarantine --db ./data/warehouse.db
PYTHONPATH=. python -m ledgerclean verify --db ./data/warehouse.db
```

## Quality Checks

```bash
cd projects/ledgerclean-etl
ruff check .
mypy ledgerclean tests
PYTHONPATH=. pytest -v
```

*(Note: `pyproject.toml` also sets `pythonpath = ["."]`, so `pytest -v` works directly when invoked inside `projects/ledgerclean-etl/`.)*
