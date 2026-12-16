CREATE TABLE IF NOT EXISTS etl_runs (
    run_id TEXT PRIMARY KEY,
    started_at_ms INTEGER NOT NULL,
    finished_at_ms INTEGER,
    status TEXT NOT NULL CHECK (status IN ('running', 'success', 'partial', 'failed')),
    files_scanned INTEGER NOT NULL DEFAULT 0,
    files_skipped INTEGER NOT NULL DEFAULT 0,
    rows_read INTEGER NOT NULL DEFAULT 0,
    rows_loaded INTEGER NOT NULL DEFAULT 0,
    rows_duplicate INTEGER NOT NULL DEFAULT 0,
    rows_quarantined INTEGER NOT NULL DEFAULT 0,
    fx_source TEXT NOT NULL DEFAULT 'offline',
    error_message TEXT
);

CREATE TABLE IF NOT EXISTS file_watermarks (
    file_sha256 TEXT PRIMARY KEY,
    filename TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES etl_runs(run_id),
    rows_read INTEGER NOT NULL,
    processed_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dim_customers (
    customer_hash TEXT PRIMARY KEY,
    email_masked TEXT NOT NULL,
    first_seen_date TEXT NOT NULL,
    region TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dim_dates (
    date_key TEXT PRIMARY KEY,
    year INTEGER NOT NULL,
    month INTEGER NOT NULL,
    day INTEGER NOT NULL,
    quarter INTEGER NOT NULL,
    year_month TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dim_products (
    sku TEXT PRIMARY KEY,
    product_name TEXT NOT NULL,
    category TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS fact_orders (
    order_id TEXT PRIMARY KEY,
    date_key TEXT NOT NULL REFERENCES dim_dates(date_key),
    customer_hash TEXT REFERENCES dim_customers(customer_hash),
    sku TEXT NOT NULL REFERENCES dim_products(sku),
    region TEXT NOT NULL,
    channel TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    original_amount REAL NOT NULL,
    currency TEXT NOT NULL,
    fx_rate_to_usd REAL NOT NULL,
    amount_usd REAL NOT NULL,
    status TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    source_file TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES etl_runs(run_id),
    loaded_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_lc_fact_date ON fact_orders(date_key);
CREATE INDEX IF NOT EXISTS idx_lc_fact_region ON fact_orders(region);
CREATE INDEX IF NOT EXISTS idx_lc_fact_category_sku ON fact_orders(sku);

CREATE TABLE IF NOT EXISTS quarantine_rows (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES etl_runs(run_id),
    source_file TEXT NOT NULL,
    row_number INTEGER NOT NULL,
    reason_code TEXT NOT NULL,
    reason_detail TEXT NOT NULL,
    raw_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_lc_quarantine_run ON quarantine_rows(run_id);
CREATE INDEX IF NOT EXISTS idx_lc_quarantine_reason ON quarantine_rows(reason_code);
