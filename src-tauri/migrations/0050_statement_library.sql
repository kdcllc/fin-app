-- Statement library: every stored statement file per account, plus page-text chunks with
-- embedding vectors for search. Core tables (not a module); not part of any v_ai_* view.
-- The runner (db.rs apply_migrations) sets PRAGMA user_version.
CREATE TABLE statement_files (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    -- Statement month 'YYYY-MM'; NULL when unknown.
    period_month TEXT NULL CHECK (period_month IS NULL OR (length(period_month) = 7 AND substr(period_month, 5, 1) = '-')),
    archived_path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    original_name TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('upload', 'import')),
    import_id INTEGER NULL REFERENCES statement_imports(id) ON DELETE SET NULL,
    -- Integer cents.
    ending_balance_cents INTEGER NULL,
    page_count INTEGER NULL,
    indexed_model TEXT NULL,
    indexed_at TEXT NULL,
    index_error TEXT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (account_id, sha256)
);
CREATE INDEX idx_statement_files_account_month ON statement_files(account_id, period_month);

CREATE TABLE statement_chunks (
    id INTEGER PRIMARY KEY,
    file_id INTEGER NOT NULL REFERENCES statement_files(id) ON DELETE CASCADE,
    page INTEGER NOT NULL CHECK (page >= 1),
    ordinal INTEGER NOT NULL,
    text TEXT NOT NULL,
    model TEXT NOT NULL,
    dims INTEGER NOT NULL,
    -- base64 of little-endian float32 bytes.
    embedding TEXT NOT NULL
);
CREATE INDEX idx_statement_chunks_file ON statement_chunks(file_id);
