CREATE TABLE statement_accounts (
  id INTEGER PRIMARY KEY,
  statement_key TEXT NOT NULL UNIQUE CHECK (length(statement_key) > 0),  -- "ofx:<BANKID or ''>:<ACCTID>"
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE csv_profiles (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  header_signature TEXT NOT NULL,   -- lower-cased trimmed header cells joined by "|"; "" when has_header = false
  mapping_json TEXT NOT NULL,       -- JSON of CsvMapping
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_csv_profiles_header ON csv_profiles(header_signature);
CREATE TABLE statement_imports (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  format TEXT NOT NULL CHECK (format IN ('ofx','csv')),
  source_file TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  period_start TEXT, period_end TEXT,
  ledger_balance_cents INTEGER, ledger_balance_date TEXT,
  created_count INTEGER NOT NULL DEFAULT 0,
  linked_count INTEGER NOT NULL DEFAULT 0,
  ignored_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  unparsed_count INTEGER NOT NULL DEFAULT 0,
  imported_at TEXT NOT NULL DEFAULT (datetime('now')),
  undone_at TEXT,
  CHECK ((ledger_balance_cents IS NULL) = (ledger_balance_date IS NULL))
);
CREATE INDEX idx_statement_imports_account ON statement_imports(account_id, imported_at);
CREATE TABLE statement_import_lines (
  id INTEGER PRIMARY KEY,
  import_id INTEGER NOT NULL REFERENCES statement_imports(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  line_key TEXT NOT NULL CHECK (length(line_key) > 0),
  action TEXT NOT NULL CHECK (action IN ('created','linked','ignored')),
  transaction_id INTEGER REFERENCES transactions(id) ON DELETE CASCADE,
  prior_state TEXT CHECK (prior_state IN ('n','c','y')),
  UNIQUE (account_id, line_key),
  CHECK ((action = 'ignored') = (transaction_id IS NULL)),
  CHECK ((action = 'linked') = (prior_state IS NOT NULL))
);
CREATE INDEX idx_statement_import_lines_import ON statement_import_lines(import_id);
CREATE INDEX idx_statement_import_lines_transaction ON statement_import_lines(transaction_id);
