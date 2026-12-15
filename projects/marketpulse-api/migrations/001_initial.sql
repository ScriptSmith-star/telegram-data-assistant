CREATE TABLE IF NOT EXISTS price_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    price REAL NOT NULL,
    quote TEXT NOT NULL DEFAULT 'USD',
    source TEXT NOT NULL,
    ts_ms INTEGER NOT NULL,
    UNIQUE(symbol, ts_ms, source)
);

CREATE INDEX IF NOT EXISTS idx_mp_snapshots_symbol_ts
    ON price_snapshots(symbol, ts_ms);

CREATE TABLE IF NOT EXISTS datasets (
    id TEXT PRIMARY KEY,
    filename TEXT NOT NULL,
    rows_count INTEGER NOT NULL,
    columns_count INTEGER NOT NULL,
    duplicate_rows INTEGER NOT NULL,
    delimiter TEXT NOT NULL,
    summary_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mp_datasets_created
    ON datasets(created_at_ms DESC);

CREATE TABLE IF NOT EXISTS dataset_rows (
    dataset_id TEXT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
    row_index INTEGER NOT NULL,
    row_json TEXT NOT NULL,
    PRIMARY KEY (dataset_id, row_index)
);

CREATE TABLE IF NOT EXISTS api_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts_ms INTEGER NOT NULL,
    level TEXT NOT NULL CHECK (level IN ('DEBUG', 'INFO', 'WARNING', 'ERROR')),
    event_type TEXT NOT NULL,
    error_id TEXT,
    request_id TEXT,
    message TEXT NOT NULL,
    data_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_mp_events_ts ON api_events(ts_ms DESC);
CREATE INDEX IF NOT EXISTS idx_mp_events_error_id ON api_events(error_id);
