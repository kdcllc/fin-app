-- Module version 2 (investments): staged-import bookkeeping (OFX, CSV, GnuCash investment imports).

CREATE TABLE investment_imports (
    id INTEGER PRIMARY KEY,
    source TEXT NOT NULL CHECK (source IN ('ofx', 'csv', 'gnucash')),
    file_name TEXT NOT NULL,
    investment_account_id INTEGER NOT NULL REFERENCES investment_accounts (account_id) ON DELETE CASCADE,
    imported_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    created_count INTEGER NOT NULL DEFAULT 0 CHECK (created_count >= 0),
    skipped_count INTEGER NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
    unparsed_count INTEGER NOT NULL DEFAULT 0 CHECK (unparsed_count >= 0)
);

CREATE TABLE investment_import_lines (
    id INTEGER PRIMARY KEY,
    import_id INTEGER NOT NULL REFERENCES investment_imports (id) ON DELETE CASCADE,
    investment_account_id INTEGER NOT NULL REFERENCES investment_accounts (account_id) ON DELETE CASCADE,
    line_key TEXT NOT NULL CHECK (length(line_key) > 0),
    content_hash TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('created', 'skipped_duplicate')),
    transaction_id INTEGER REFERENCES transactions (id) ON DELETE CASCADE,
    UNIQUE (investment_account_id, line_key)
);

CREATE INDEX idx_investment_import_lines_import ON investment_import_lines (import_id);

CREATE INDEX idx_investment_import_lines_hash ON investment_import_lines (investment_account_id, content_hash);
