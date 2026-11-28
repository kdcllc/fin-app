-- Migration 10 — GnuCash full-import overlap links (goal gnucash-full-import, task 01).
--
-- Records that a GnuCash transaction (by GUID) was matched to an existing fin-app
-- transaction instead of being imported again. Deleting the transaction removes its link.

CREATE TABLE gnucash_import_links (
    txn_guid TEXT PRIMARY KEY CHECK (length(txn_guid) > 0),
    transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_gnucash_import_links_transaction ON gnucash_import_links(transaction_id);
