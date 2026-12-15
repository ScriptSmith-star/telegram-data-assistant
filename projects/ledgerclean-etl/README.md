# LedgerClean ETL

A standalone **Python 3.11+** idempotent multi-currency ETL pipeline that ingests messy regional sales files (CSV/TSV/JSON/JSONL), validates & normalizes them with **Pydantic v2**, protects customer PII, quarantines corrupt rows, loads a **SQLite (WAL) star schema**, and renders standalone **HTML (inline SVG), Markdown, CSV, and JSON** reports.

Works **100% offline with zero configuration** using bundled deterministic FX rates and messy sample files (`samples/`).

## Key Features

- **Multi-Format Extraction:** CSV, TSV, JSON, and JSONL with UTF-8 BOM stripping, automatic delimiter sniffing (`, ; \t |`), and schema-alias mapping (`orderId` → `order_id`, `cust_email` → `customer_email`, `total_amount` → `amount`, etc.).
- **Normalization & Validation:** EU (`2.400,00`) and US (`$1,098.00`) numeric parsing, ISO/DMY/MDY date resolution, multi-currency FX conversion to USD (offline table, live `open.er-api.com`, or companion `MarketPulse API` via `--fx-url`).
- **Idempotency & Deduplication:** SHA-256 `file_watermarks` skip unchanged files on re-runs, while primary-key `order_id` deduplicates both in-file and cross-file duplicates.
- **Sanitized Dead-Letter Quarantine:** Corrupt rows never crash the batch — they are written to `quarantine_rows` with `reason_code`, scrubbed `reason_detail`, an **allowlisted, PII-redacted JSON payload** (no raw emails, phones, cards, names, addresses, or verbatim malformed JSONL lines), and an `expires_at_ms` retention timestamp (default **30 days**, purged via `ledgerclean purge-quarantine`).
- **Privacy & Security (Pseudonymization, Not Full Anonymization):** Customer emails are masked (`s***r@n***.example`) and paired with a salted SHA-256 `customer_hash` in `dim_customers` / `fact_orders`. Because salted SHA-256 is deterministic, this provides **pseudonymization** rather than irreversible anonymization. All exported CSV cells are neutralized against **CWE-1236 formula injection**.
- **Strict Salt Management:** No hardcoded salt exists in source code. In `staging` / `production` (`LEDGERCLEAN_ENV`), `LEDGERCLEAN_PII_SALT` is **required**, must be **≥ 32 characters**, and rejects placeholder/low-entropy values. Generate one with:
  ```bash
  python3 -c "import secrets; print(secrets.token_hex(32))"
  ```
  *Rotation note:* Rotating `LEDGERCLEAN_PII_SALT` changes newly generated `customer_hash` values. To preserve customer linkage across a rotation, perform a controlled backfill from the source files (or record the salt version per run) before retiring the old salt.
- **Star Schema:** `dim_customers`, `dim_dates`, `dim_products`, `fact_orders`, plus audit tables `etl_runs`, `file_watermarks`, and `quarantine_rows`.
- **Zero-Dependency Reporting:** Generates `report.html` (embedded responsive inline SVG charts — no external CDN), `report.md`, `clean_orders.csv`, `quarantine_rows.csv`, and `summary.json`.

## Quickstart (Offline, Zero Config)

```bash
cd projects/ledgerclean-etl
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-dev.txt

# 1. Ingest the 3 bundled messy sample files (EMEA, NA, APAC)
python -m ledgerclean ingest --input samples --db ./data/warehouse.db

# 2. Re-run to verify idempotency (all 3 files skipped)
python -m ledgerclean ingest --input samples --db ./data/warehouse.db

# 3. Generate standalone reports
python -m ledgerclean report --db ./data/warehouse.db --out ./out

# 4. Inspect runs, quarantine, and warehouse integrity
python -m ledgerclean runs --db ./data/warehouse.db
python -m ledgerclean quarantine --db ./data/warehouse.db
python -m ledgerclean verify --db ./data/warehouse.db
```

## Quality Checks

```bash
ruff check .
mypy ledgerclean
pytest -v
```
