-- Records pushes of fin-app transactions into a GnuCash SQLite book.
CREATE TABLE gnucash_pushes (
    id INTEGER PRIMARY KEY,
    book_path_hash TEXT NOT NULL,
    pushed_at TEXT NOT NULL DEFAULT (datetime('now')),
    backup_path TEXT NOT NULL,
    transaction_count INTEGER NOT NULL
);

CREATE TABLE gnucash_push_links (
    transaction_id INTEGER PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    push_id INTEGER NOT NULL REFERENCES gnucash_pushes(id) ON DELETE CASCADE,
    txn_guid TEXT NOT NULL UNIQUE CHECK (length(txn_guid) = 32),
    -- Hash of date, splits and amounts at push time (detects "changed since push").
    content_hash TEXT NOT NULL
);
