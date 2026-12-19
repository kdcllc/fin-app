-- Receipt library (never edited later). Additive: one new table, nothing existing changes.
-- Money = INTEGER cents. archived_path is relative to the book folder, forward slashes
-- (receipts/<business or Personal>/<year>/...). The receipt's text (PDF text or OCR) is kept on
-- the row; receipts are short, so it is searched with LIKE rather than an FTS index.

CREATE TABLE receipts (
    id INTEGER PRIMARY KEY,
    business_id INTEGER NULL REFERENCES businesses (id) ON DELETE SET NULL,
    payee_id INTEGER NULL REFERENCES payees (id) ON DELETE SET NULL,
    merchant TEXT NULL,
    receipt_date TEXT NULL,
    total_cents INTEGER NULL CHECK (total_cents IS NULL OR total_cents >= 0),
    transaction_id INTEGER NULL REFERENCES transactions (id) ON DELETE SET NULL,
    archived_path TEXT NOT NULL,
    sha256 TEXT NOT NULL UNIQUE,
    original_name TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    page_count INTEGER NULL,
    pages_unread INTEGER NOT NULL DEFAULT 0,
    notes TEXT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_receipts_transaction ON receipts (transaction_id);
CREATE INDEX idx_receipts_date ON receipts (receipt_date);
CREATE INDEX idx_receipts_business ON receipts (business_id);
