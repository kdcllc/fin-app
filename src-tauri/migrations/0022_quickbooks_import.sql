-- Migration 22 — QuickBooks import provenance (goal quickbooks-import, task 01).
--
-- One `quickbooks_imports` row per committed QuickBooks import; `quickbooks_import_accounts`
-- maps a QuickBooks account key ("acct:<full name>") to the fin-app account it was created
-- as or matched to; `quickbooks_import_txns` maps a QuickBooks transaction key to the
-- fin-app transaction it was imported as (linked = 0) or matched to (linked = 1).
-- Deleting the account or transaction removes its link; deleting an import row keeps the
-- links with a NULL import_id.

CREATE TABLE quickbooks_imports (
    id INTEGER PRIMARY KEY,
    mode TEXT NOT NULL CHECK (mode IN ('full_history', 'opening_balances')),
    file_names TEXT NOT NULL, -- JSON array of base names
    accounts_created INTEGER NOT NULL DEFAULT 0,
    accounts_matched INTEGER NOT NULL DEFAULT 0,
    transactions_imported INTEGER NOT NULL DEFAULT 0,
    transactions_linked INTEGER NOT NULL DEFAULT 0,
    imported_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE quickbooks_import_accounts (
    qb_key TEXT PRIMARY KEY CHECK (length(qb_key) > 0),
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    import_id INTEGER REFERENCES quickbooks_imports(id) ON DELETE SET NULL
);

CREATE INDEX idx_quickbooks_import_accounts_account ON quickbooks_import_accounts(account_id);

CREATE TABLE quickbooks_import_txns (
    txn_key TEXT PRIMARY KEY CHECK (length(txn_key) > 0),
    transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    import_id INTEGER REFERENCES quickbooks_imports(id) ON DELETE SET NULL,
    linked INTEGER NOT NULL DEFAULT 0 CHECK (linked IN (0, 1)) -- 1 = matched to an existing transaction
);

CREATE INDEX idx_quickbooks_import_txns_transaction ON quickbooks_import_txns(transaction_id);
