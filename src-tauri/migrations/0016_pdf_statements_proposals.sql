-- Migration 16 — PDF statements, reviewable change sets (goal llm-deferred-work, task 01).
-- Rebuilds statement_imports (SQLite 12-step procedure; foreign keys are OFF while
-- migrations run) so `format` may be 'pdf', adds PDF-related nullable columns, and
-- creates pdf_layouts, change_sets and change_set_items.

CREATE TABLE statement_imports_new (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  format TEXT NOT NULL CHECK (format IN ('ofx','csv','pdf')),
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
  opening_balance_cents INTEGER,
  opening_balance_date TEXT,
  extraction_method TEXT CHECK (extraction_method IS NULL OR extraction_method IN ('text','layout_ai','ocr','vision')),
  checks_json TEXT,
  CHECK ((ledger_balance_cents IS NULL) = (ledger_balance_date IS NULL)),
  CHECK ((opening_balance_cents IS NULL) = (opening_balance_date IS NULL))
);
INSERT INTO statement_imports_new
  (id, account_id, format, source_file, content_hash, period_start, period_end,
   ledger_balance_cents, ledger_balance_date, created_count, linked_count, ignored_count,
   skipped_count, unparsed_count, imported_at, undone_at)
SELECT id, account_id, format, source_file, content_hash, period_start, period_end,
   ledger_balance_cents, ledger_balance_date, created_count, linked_count, ignored_count,
   skipped_count, unparsed_count, imported_at, undone_at
FROM statement_imports;
DROP TABLE statement_imports;
ALTER TABLE statement_imports_new RENAME TO statement_imports;
CREATE INDEX idx_statement_imports_account ON statement_imports(account_id, imported_at);

CREATE TABLE pdf_layouts (
  id INTEGER PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  layout_json TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('heuristic','layout_ai','manual')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (fingerprint)
);

CREATE TABLE change_sets (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER,
  title TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('agent','user')),
  status TEXT NOT NULL CHECK (status IN ('staged','committed','rejected','undone')),
  created_at TEXT NOT NULL,
  committed_at TEXT,
  undone_at TEXT
);

CREATE TABLE change_set_items (
  id INTEGER PRIMARY KEY,
  change_set_id INTEGER NOT NULL REFERENCES change_sets(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('recategorize_split','edit_transaction_memo','edit_split_memo','set_payee','assign_tax_line','reconcile_mark')),
  transaction_id INTEGER,
  split_index INTEGER,
  account_id INTEGER,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','accepted','rejected')),
  applied INTEGER NOT NULL DEFAULT 0 CHECK (applied IN (0,1)),
  note TEXT,
  UNIQUE (change_set_id, seq)
);
CREATE INDEX idx_change_set_items_set ON change_set_items(change_set_id);
