-- Core schema baseline: a new book starts here (user_version 51). Module tables live in modules/<id>/.
-- generated from migrations 0001-0051; do not edit; new changes go in a new numbered file.

CREATE TABLE recurring_bills (
    id INTEGER PRIMARY KEY,
    payee_id INTEGER NOT NULL REFERENCES payees (id),
    frequency TEXT NOT NULL CHECK (frequency IN ('monthly', 'quarterly', 'annual')),
    expected_amount_cents INTEGER,
    due_day INTEGER NOT NULL CHECK (due_day BETWEEN 1 AND 31),
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
, anchor_month INTEGER NOT NULL DEFAULT 1 CHECK (anchor_month BETWEEN 1 AND 12), anchor_phase INTEGER NOT NULL DEFAULT 1 CHECK (anchor_phase BETWEEN 1 AND 3));

CREATE TABLE import_log (
    id INTEGER PRIMARY KEY,
    source_file TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    imported_at TEXT NOT NULL DEFAULT (datetime('now')),
    row_count INTEGER NOT NULL
, archived_path TEXT NULL, archived_sha256 TEXT NULL);

CREATE TABLE recurring_bill_suggestion_dismissals (
    signature TEXT PRIMARY KEY,
    payee_id INTEGER NOT NULL REFERENCES payees (id),
    frequency TEXT NOT NULL CHECK (frequency IN ('monthly', 'quarterly', 'annual')),
    due_day INTEGER NOT NULL CHECK (due_day BETWEEN 1 AND 31),
    expected_amount_cents INTEGER,
    dismissed_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE "accounts" (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('ASSET', 'LIABILITY', 'INCOME', 'EXPENSE', 'EQUITY')),
    subtype TEXT,
    parent_id INTEGER REFERENCES accounts (id),
    placeholder INTEGER NOT NULL DEFAULT 0 CHECK (placeholder IN (0, 1)),
    system_role TEXT UNIQUE CHECK (
        system_role IS NULL OR system_role IN (
            'root_asset', 'root_liability', 'root_income', 'root_expense', 'root_equity',
            'uncategorized', 'opening_balances'
        )
    ),
    last4 TEXT,
    gnucash_guid TEXT,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)), commodity_id INTEGER DEFAULT NULL REFERENCES commodities (id),
    CHECK (
        (type = 'ASSET' AND (subtype IS NULL OR subtype IN ('bank', 'cash', 'savings')))
        OR (type = 'LIABILITY' AND (subtype IS NULL OR subtype IN ('credit_card', 'loan')))
        OR (type IN ('INCOME', 'EXPENSE', 'EQUITY') AND subtype IS NULL)
    ),
    CHECK (
        parent_id IS NOT NULL
        OR (system_role IS NOT NULL AND system_role IN ('root_asset', 'root_liability', 'root_income', 'root_expense', 'root_equity'))
    ),
    CHECK (parent_id IS NULL OR parent_id != id)
);

CREATE TABLE legacy_category_map (
    category_id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE
);

CREATE TABLE "payees" (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    default_category_id INTEGER REFERENCES accounts (id),
    default_account_id INTEGER REFERENCES accounts (id),
    notes TEXT,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
);

CREATE TABLE transactions (
    id INTEGER PRIMARY KEY,
    date TEXT NOT NULL,
    payee_id INTEGER REFERENCES payees (id),
    memo TEXT,
    source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'xlsx', 'gnucash')),
    external_ref TEXT,
    source_sheet TEXT CHECK (source != 'xlsx' OR source_sheet IS NOT NULL),
    source_row INTEGER CHECK (source != 'xlsx' OR source_row IS NOT NULL),
    source_col INTEGER CHECK (source != 'xlsx' OR source_col IS NOT NULL),
    occurrence_index INTEGER CHECK (
        source != 'xlsx'
        OR (occurrence_index IS NOT NULL AND occurrence_index >= 1)
    ),
    import_account_id INTEGER REFERENCES accounts (id),
    import_amount_cents INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), check_number TEXT NULL
    CHECK (check_number IS NULL OR (length(check_number) BETWEEN 1 AND 20)),
    -- NULLs are distinct in a unique index, so xlsx rows must carry the snapshot.
    CHECK (
        source != 'xlsx'
        OR (import_account_id IS NOT NULL AND import_amount_cents IS NOT NULL)
    )
);

CREATE TABLE splits (
    id INTEGER PRIMARY KEY,
    transaction_id INTEGER NOT NULL REFERENCES transactions (id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES accounts (id),
    -- Signed integer cents, debit-positive; a transaction's splits sum to 0.
    amount_cents INTEGER NOT NULL,
    memo TEXT,
    reconcile_state TEXT NOT NULL DEFAULT 'n' CHECK (reconcile_state IN ('n', 'c', 'y'))
, quantity INTEGER DEFAULT NULL);

CREATE TABLE gnucash_import_links (
    txn_guid TEXT PRIMARY KEY CHECK (length(txn_guid) > 0),
    transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE reconciliations (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  statement_date TEXT NOT NULL,
  ending_balance_cents INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('in_progress','finished')),
  split_count INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT
, transaction_count INTEGER);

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

CREATE TABLE account_views (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) BETWEEN 1 AND 80),
  criteria_json TEXT NOT NULL,
  sort_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE account_view_state (
  scope TEXT PRIMARY KEY CHECK (scope IN ('accounts_page')),
  view_ref TEXT NOT NULL,      -- "preset:<AccountViewPresetId>" or "saved:<id>"
  sort_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE chat_conversations (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  model TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE chat_messages (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content TEXT NOT NULL,
  figure_check_ok INTEGER CHECK (figure_check_ok IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (conversation_id, seq)
);

CREATE TABLE chat_tool_calls (
  id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  tool_name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  ok INTEGER NOT NULL CHECK (ok IN (0,1)),
  transaction_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now')), action_status TEXT NULL
    CHECK (action_status IN ('pending', 'confirmed', 'cancelled', 'failed')), action_result_json TEXT NULL, action_updated_at TEXT NULL,
  UNIQUE (message_id, seq)
);

CREATE TABLE tax_lines (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  form TEXT NOT NULL,
  line TEXT,
  label TEXT NOT NULL,
  txf_code TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('deduction','income','business_expense','business_income','info')),
  sort_order INTEGER NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1))
);

CREATE TABLE account_tax_lines (
  account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  tax_line_id INTEGER NOT NULL REFERENCES tax_lines(id)
);

CREATE TABLE "statement_imports" (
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
  checks_json TEXT, archived_path TEXT NULL, archived_sha256 TEXT NULL,
  CHECK ((ledger_balance_cents IS NULL) = (ledger_balance_date IS NULL)),
  CHECK ((opening_balance_cents IS NULL) = (opening_balance_date IS NULL))
);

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

CREATE TABLE businesses (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    legal_name TEXT,
    address TEXT,
    email TEXT,
    phone TEXT,
    website TEXT,
    tax_id TEXT,
    slogan TEXT,
    logo_png_base64 TEXT NULL,
    payment_terms_days INTEGER NOT NULL DEFAULT 30 CHECK (payment_terms_days >= 0),
    payment_instructions TEXT,
    remit_to TEXT,
    default_notes TEXT,
    thank_you_message TEXT DEFAULT 'Thank you for your business!',
    number_pattern TEXT NOT NULL DEFAULT '{YYYY}{SEQ:4}',
    next_seq INTEGER NOT NULL DEFAULT 1 CHECK (next_seq >= 1),
    seq_reset_yearly INTEGER NOT NULL DEFAULT 1 CHECK (seq_reset_yearly IN (0, 1)),
    seq_year INTEGER NULL,
    credit_number_pattern TEXT NOT NULL DEFAULT 'CN-{YYYY}{SEQ:4}',
    credit_next_seq INTEGER NOT NULL DEFAULT 1 CHECK (credit_next_seq >= 1),
    credit_seq_year INTEGER NULL,
    default_tax_rate_bp INTEGER NOT NULL DEFAULT 0 CHECK (default_tax_rate_bp >= 0),
    currency TEXT NOT NULL DEFAULT 'USD',
    is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
, estimate_number_pattern TEXT NOT NULL DEFAULT 'Q-{YYYY}{SEQ:4}', estimate_next_seq INTEGER NOT NULL DEFAULT 1 CHECK (estimate_next_seq >= 1), estimate_seq_year INTEGER NULL, estimate_valid_days INTEGER NOT NULL DEFAULT 30 CHECK (estimate_valid_days >= 0), invoice_email_subject TEXT NULL, invoice_email_body TEXT NULL, reminder_email_subject TEXT NULL, reminder_email_body TEXT NULL, estimate_email_subject TEXT NULL, estimate_email_body TEXT NULL, late_fee_kind TEXT NOT NULL DEFAULT 'none' CHECK (late_fee_kind IN ('none', 'percent', 'flat')), late_fee_value INTEGER NOT NULL DEFAULT 0 CHECK (late_fee_value >= 0), late_fee_after_days INTEGER NOT NULL DEFAULT 30 CHECK (late_fee_after_days >= 0), seq_scope TEXT NOT NULL DEFAULT 'business'
    CHECK (seq_scope IN ('business', 'customer')), legal_structure TEXT NULL
    CHECK (legal_structure IS NULL OR legal_structure IN
        ('sole_proprietor', 'single_member_llc', 'multi_member_llc', 'partnership', 'corporation')), tax_treatment TEXT NULL
    CHECK (tax_treatment IS NULL OR tax_treatment IN
        ('schedule_c', 'form_1065', 'form_1120s', 'form_1120')));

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

CREATE TABLE quickbooks_import_txns (
    txn_key TEXT PRIMARY KEY CHECK (length(txn_key) > 0),
    transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    import_id INTEGER REFERENCES quickbooks_imports(id) ON DELETE SET NULL,
    linked INTEGER NOT NULL DEFAULT 0 CHECK (linked IN (0, 1)) -- 1 = matched to an existing transaction
);

CREATE TABLE account_bank_details (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    bank_name TEXT,
    holder_name TEXT,
    routing_number TEXT CHECK (
        routing_number IS NULL
        OR (length(routing_number) = 9 AND routing_number NOT GLOB '*[^0-9]*')
    ),
    wire_routing_number TEXT CHECK (
        wire_routing_number IS NULL
        OR (length(wire_routing_number) = 9 AND wire_routing_number NOT GLOB '*[^0-9]*')
    ),
    swift_code TEXT CHECK (swift_code IS NULL OR length(swift_code) IN (8, 11)),
    account_number TEXT,
    phone TEXT,
    website TEXT,
    address TEXT,
    notes TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE payee_aliases (
    alias_key TEXT PRIMARY KEY CHECK (length(alias_key) > 0),
    payee_id INTEGER NOT NULL REFERENCES payees(id) ON DELETE CASCADE,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE category_merges (
    source_id INTEGER PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
    target_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    CHECK (source_id <> target_id)
);

CREATE TABLE insurance_policies (
    id INTEGER PRIMARY KEY,
    insurer TEXT NOT NULL,
    payee_id INTEGER NULL REFERENCES payees (id) ON DELETE SET NULL,
    label TEXT NOT NULL,
    policy_number TEXT NULL,
    term_start TEXT NULL,
    term_end TEXT NULL,
    notes TEXT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
, owner TEXT NOT NULL DEFAULT 'personal' CHECK (owner IN ('personal', 'business')));

CREATE TABLE bill_documents (
    id INTEGER PRIMARY KEY,
    bill_id INTEGER NOT NULL REFERENCES bills (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('statement', 'payment', 'other')),
    archived_path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    original_name TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('upload', 'backfill', 'sync')),
    amount_cents INTEGER NULL,
    doc_date TEXT NULL,
    page_count INTEGER NULL,
    pages_unread INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (bill_id, sha256)
);

CREATE TABLE bill_payment_links (
    id INTEGER PRIMARY KEY,
    bill_id INTEGER NOT NULL REFERENCES bills (id) ON DELETE CASCADE,
    transaction_id INTEGER NOT NULL REFERENCES transactions (id) ON DELETE CASCADE,
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    source TEXT NOT NULL CHECK (source IN ('match', 'manual')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (bill_id, transaction_id)
);

CREATE TABLE bill_match_ignores (
    bill_id INTEGER NOT NULL REFERENCES bills (id) ON DELETE CASCADE,
    transaction_id INTEGER NOT NULL REFERENCES transactions (id) ON DELETE CASCADE,
    PRIMARY KEY (bill_id, transaction_id)
);

CREATE TABLE insurance_documents (
    id INTEGER PRIMARY KEY,
    policy_id INTEGER NOT NULL REFERENCES insurance_policies (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('declarations', 'policy', 'endorsement', 'other')),
    archived_path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    original_name TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('upload', 'sync')),
    page_count INTEGER NULL,
    pages_unread INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (policy_id, sha256)
);

CREATE TABLE document_pages (
    id INTEGER PRIMARY KEY,
    owner TEXT NOT NULL CHECK (owner IN ('bill', 'insurance')),
    document_id INTEGER NOT NULL,
    page_no INTEGER NOT NULL CHECK (page_no >= 1),
    text TEXT NOT NULL,
    UNIQUE (owner, document_id, page_no)
);

CREATE VIRTUAL TABLE document_pages_fts USING fts5(
    text,
    content = 'document_pages',
    content_rowid = 'id'
);

CREATE TABLE outlook_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  client_id TEXT
);

CREATE TABLE outlook_connections (
  business_id INTEGER PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL UNIQUE,
  address TEXT NOT NULL,
  name TEXT,
  refresh_token TEXT,
  token_updated_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
, send_as TEXT);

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

CREATE TABLE book_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE "bills" (
    id INTEGER PRIMARY KEY,
    payee_id INTEGER NOT NULL REFERENCES payees (id),
    period TEXT NOT NULL CHECK (
        length(period) = 7
        AND substr(period, 5, 1) = '-'
        AND substr(period, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'
        AND substr(period, 6, 2) GLOB '[0-9][0-9]'
        AND CAST(substr(period, 6, 2) AS INTEGER) BETWEEN 1 AND 12
    ),
    amount_due_cents INTEGER NULL,
    due_date TEXT NULL,
    statement_date TEXT NULL,
    insurance_policy_id INTEGER NULL REFERENCES insurance_policies (id) ON DELETE SET NULL,
    fields_reviewed INTEGER NOT NULL DEFAULT 0 CHECK (fields_reviewed IN (0, 1)),
    notes TEXT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE "commodities" (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (
        kind IN ('stock', 'etf', 'mutual_fund', 'bond', 'cash_equivalent', 'metal', 'other')
    ),
    symbol TEXT,
    name TEXT NOT NULL,
    exchange TEXT,
    cusip TEXT,
    -- Power of ten: 1, 10, 100, ... (stored quantity = real quantity * scale).
    quantity_scale INTEGER NOT NULL DEFAULT 1000000 CHECK (
        quantity_scale IN (
            1, 10, 100, 1000, 10000, 100000, 1000000, 10000000, 100000000,
            1000000000, 10000000000, 100000000000, 1000000000000
        )
    ),
    price_scale INTEGER NOT NULL DEFAULT 1000000 CHECK (price_scale > 0),
    quote_source TEXT NOT NULL DEFAULT 'none' CHECK (
        quote_source IN ('none', 'tiingo', 'yahoo', 'cnbc', 'goldprice', 'metalcharts')
    ),
    quote_symbol TEXT,
    collectible INTEGER NOT NULL DEFAULT 0 CHECK (collectible IN (0, 1)),
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE "prices" (
    id INTEGER PRIMARY KEY,
    commodity_id INTEGER NOT NULL REFERENCES commodities (id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    -- Price per whole unit, scaled by the commodity's price_scale.
    price INTEGER NOT NULL CHECK (price >= 0),
    source TEXT NOT NULL CHECK (
        source IN (
            'manual', 'transaction', 'tiingo', 'alphavantage', 'yahoo', 'cnbc',
            'goldprice', 'metalcharts', 'import', 'gnucash'
        )
    ),
    fetched_at TEXT, dealer TEXT CHECK (dealer IS NULL OR length(dealer) BETWEEN 1 AND 60),
    UNIQUE (commodity_id, date, source)
);

CREATE TABLE module_schema (
    module_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL CHECK (version >= 1)
);

CREATE TABLE recurring_bill_payment_links (
    transaction_id INTEGER PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    recurring_bill_id INTEGER NOT NULL REFERENCES recurring_bills(id) ON DELETE CASCADE,
    period TEXT NOT NULL CHECK (period GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
    created_at TEXT NOT NULL
);

CREATE TABLE gnucash_pushes (
    id INTEGER PRIMARY KEY,
    book_path_hash TEXT NOT NULL,
    pushed_at TEXT NOT NULL DEFAULT (datetime('now')),
    backup_path TEXT NOT NULL,
    transaction_count INTEGER NOT NULL
);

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
    created_at TEXT NOT NULL DEFAULT (datetime('now')), month_guess_failed_hash TEXT NULL,
    UNIQUE (account_id, sha256)
);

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

CREATE TABLE "gnucash_push_links" (
    transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    push_id INTEGER NOT NULL REFERENCES gnucash_pushes(id) ON DELETE CASCADE,
    book_path_hash TEXT NOT NULL,
    txn_guid TEXT NOT NULL CHECK (length(txn_guid) = 32),
    -- Hash of date, splits and amounts at push time (detects "changed since push").
    content_hash TEXT NOT NULL,
    PRIMARY KEY (transaction_id, book_path_hash),
    UNIQUE (book_path_hash, txn_guid)
);

CREATE VIRTUAL TABLE statement_chunks_fts USING fts5(
    text,
    content = 'statement_chunks',
    content_rowid = 'id'
);

CREATE INDEX idx_recurring_bills_payee_id ON recurring_bills (payee_id);

CREATE INDEX idx_import_log_content_hash ON import_log (content_hash);

CREATE INDEX idx_recurring_suggestion_dismissals_payee
ON recurring_bill_suggestion_dismissals (payee_id);

CREATE INDEX idx_accounts_parent_id ON accounts (parent_id);

CREATE INDEX idx_accounts_type_archived_name ON accounts (type, archived, name, id);

CREATE INDEX idx_transactions_date ON transactions (date);

CREATE INDEX idx_transactions_payee_id ON transactions (payee_id);

CREATE INDEX idx_splits_transaction_id ON splits (transaction_id);

CREATE INDEX idx_splits_account_id ON splits (account_id);

CREATE UNIQUE INDEX idx_transactions_xlsx_identity
ON transactions (
    payee_id,
    import_account_id,
    date,
    import_amount_cents,
    source_sheet,
    source_row,
    source_col,
    occurrence_index
)
WHERE source = 'xlsx';

CREATE INDEX idx_transactions_xlsx_business
ON transactions (source, payee_id, import_account_id, date, import_amount_cents);

CREATE INDEX idx_gnucash_import_links_transaction ON gnucash_import_links(transaction_id);

CREATE UNIQUE INDEX reconciliations_one_in_progress ON reconciliations(account_id) WHERE status = 'in_progress';

CREATE INDEX reconciliations_account ON reconciliations(account_id, status, statement_date);

CREATE INDEX idx_csv_profiles_header ON csv_profiles(header_signature);

CREATE INDEX idx_statement_import_lines_import ON statement_import_lines(import_id);

CREATE INDEX idx_statement_import_lines_transaction ON statement_import_lines(transaction_id);

CREATE INDEX idx_chat_tool_calls_message ON chat_tool_calls(message_id);

CREATE INDEX idx_account_tax_lines_tax_line ON account_tax_lines(tax_line_id);

CREATE INDEX idx_statement_imports_account ON statement_imports(account_id, imported_at);

CREATE INDEX idx_change_set_items_set ON change_set_items(change_set_id);

CREATE UNIQUE INDEX idx_businesses_single_default ON businesses (is_default) WHERE is_default = 1;

CREATE INDEX idx_quickbooks_import_accounts_account ON quickbooks_import_accounts(account_id);

CREATE INDEX idx_quickbooks_import_txns_transaction ON quickbooks_import_txns(transaction_id);

CREATE INDEX idx_payee_aliases_payee_id ON payee_aliases(payee_id);

CREATE INDEX idx_category_merges_target ON category_merges (target_id);

CREATE INDEX idx_bill_documents_path ON bill_documents (archived_path);

CREATE INDEX idx_bill_payment_links_txn ON bill_payment_links (transaction_id);

CREATE INDEX idx_insurance_documents_path ON insurance_documents (archived_path);

CREATE INDEX idx_receipts_transaction ON receipts (transaction_id);

CREATE INDEX idx_receipts_date ON receipts (receipt_date);

CREATE INDEX idx_receipts_business ON receipts (business_id);

CREATE INDEX idx_bills_period ON bills (period);

CREATE INDEX idx_bills_payee_period ON bills (payee_id, period);

CREATE INDEX idx_accounts_commodity_id ON accounts (commodity_id);

CREATE UNIQUE INDEX idx_commodities_kind_symbol
    ON commodities (kind, symbol) WHERE symbol IS NOT NULL;

CREATE INDEX idx_prices_commodity_date ON prices (commodity_id, date);

CREATE INDEX idx_recurring_bill_payment_links_bill_period
    ON recurring_bill_payment_links (recurring_bill_id, period);

CREATE INDEX idx_statement_files_account_month ON statement_files(account_id, period_month);

CREATE INDEX idx_statement_chunks_file ON statement_chunks(file_id);

CREATE INDEX idx_gnucash_push_links_push ON gnucash_push_links(push_id);

CREATE TRIGGER document_pages_ai AFTER INSERT ON document_pages BEGIN
    INSERT INTO document_pages_fts (rowid, text) VALUES (new.id, new.text);
END;

CREATE TRIGGER document_pages_ad AFTER DELETE ON document_pages BEGIN
    INSERT INTO document_pages_fts (document_pages_fts, rowid, text)
    VALUES ('delete', old.id, old.text);
END;

CREATE TRIGGER document_pages_au AFTER UPDATE ON document_pages BEGIN
    INSERT INTO document_pages_fts (document_pages_fts, rowid, text)
    VALUES ('delete', old.id, old.text);
    INSERT INTO document_pages_fts (rowid, text) VALUES (new.id, new.text);
END;

CREATE TRIGGER bill_documents_ad AFTER DELETE ON bill_documents BEGIN
    DELETE FROM document_pages WHERE owner = 'bill' AND document_id = old.id;
END;

CREATE TRIGGER insurance_documents_ad AFTER DELETE ON insurance_documents BEGIN
    DELETE FROM document_pages WHERE owner = 'insurance' AND document_id = old.id;
END;

CREATE TRIGGER statement_chunks_ai AFTER INSERT ON statement_chunks BEGIN
    INSERT INTO statement_chunks_fts (rowid, text) VALUES (new.id, new.text);
END;

CREATE TRIGGER statement_chunks_ad AFTER DELETE ON statement_chunks BEGIN
    INSERT INTO statement_chunks_fts (statement_chunks_fts, rowid, text)
    VALUES ('delete', old.id, old.text);
END;

CREATE TRIGGER statement_chunks_au AFTER UPDATE ON statement_chunks BEGIN
    INSERT INTO statement_chunks_fts (statement_chunks_fts, rowid, text)
    VALUES ('delete', old.id, old.text);
    INSERT INTO statement_chunks_fts (rowid, text) VALUES (new.id, new.text);
END;

CREATE VIEW v_ai_accounts AS
WITH RECURSIVE chain(id, path) AS (
  SELECT id, name FROM accounts WHERE parent_id IS NULL
  UNION ALL
  SELECT a.id, chain.path || ':' || a.name
  FROM accounts a JOIN chain ON a.parent_id = chain.id
)
SELECT a.id AS id,
       a.name AS name,
       chain.path AS path,
       a.type AS type,
       a.parent_id AS parent_id,
       a.placeholder AS placeholder,
       a.archived AS archived,
       tl.code AS tax_line_code
FROM accounts a
JOIN chain ON chain.id = a.id
LEFT JOIN account_tax_lines atl ON atl.account_id = a.id
LEFT JOIN tax_lines tl ON tl.id = atl.tax_line_id;

CREATE VIEW v_ai_splits AS
SELECT s.id AS split_id,
       s.transaction_id AS transaction_id,
       t.date AS date,
       p.name AS payee,
       t.memo AS transaction_memo,
       s.memo AS split_memo,
       s.account_id AS account_id,
       va.path AS account_path,
       va.type AS account_type,
       s.amount_cents AS amount_cents,
       s.reconcile_state AS reconcile_state
FROM splits s
JOIN transactions t ON t.id = s.transaction_id
LEFT JOIN payees p ON p.id = t.payee_id
JOIN v_ai_accounts va ON va.id = s.account_id;

CREATE VIEW v_ai_tax_lines AS
SELECT id, code, form, line, label, kind
FROM tax_lines
WHERE archived = 0;

CREATE VIEW v_ai_transactions AS
SELECT t.id AS id,
       t.date AS date,
       p.name AS payee,
       t.memo AS memo,
       t.check_number AS check_number
FROM transactions t
LEFT JOIN payees p ON p.id = t.payee_id;

INSERT INTO "accounts" ("id", "name", "type", "subtype", "parent_id", "placeholder", "system_role", "last4", "gnucash_guid", "archived", "commodity_id") VALUES (1, 'Assets', 'ASSET', NULL, NULL, 1, 'root_asset', NULL, NULL, 0, NULL);
INSERT INTO "accounts" ("id", "name", "type", "subtype", "parent_id", "placeholder", "system_role", "last4", "gnucash_guid", "archived", "commodity_id") VALUES (2, 'Liabilities', 'LIABILITY', NULL, NULL, 1, 'root_liability', NULL, NULL, 0, NULL);
INSERT INTO "accounts" ("id", "name", "type", "subtype", "parent_id", "placeholder", "system_role", "last4", "gnucash_guid", "archived", "commodity_id") VALUES (3, 'Income', 'INCOME', NULL, NULL, 1, 'root_income', NULL, NULL, 0, NULL);
INSERT INTO "accounts" ("id", "name", "type", "subtype", "parent_id", "placeholder", "system_role", "last4", "gnucash_guid", "archived", "commodity_id") VALUES (4, 'Expenses', 'EXPENSE', NULL, NULL, 1, 'root_expense', NULL, NULL, 0, NULL);
INSERT INTO "accounts" ("id", "name", "type", "subtype", "parent_id", "placeholder", "system_role", "last4", "gnucash_guid", "archived", "commodity_id") VALUES (5, 'Equity', 'EQUITY', NULL, NULL, 1, 'root_equity', NULL, NULL, 0, NULL);
INSERT INTO "accounts" ("id", "name", "type", "subtype", "parent_id", "placeholder", "system_role", "last4", "gnucash_guid", "archived", "commodity_id") VALUES (6, 'Uncategorized', 'EXPENSE', NULL, 4, 0, 'uncategorized', NULL, NULL, 0, NULL);
INSERT INTO "accounts" ("id", "name", "type", "subtype", "parent_id", "placeholder", "system_role", "last4", "gnucash_guid", "archived", "commodity_id") VALUES (7, 'Opening Balances', 'EQUITY', NULL, 5, 0, 'opening_balances', NULL, NULL, 0, NULL);

INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (1, 'SCH_A_MEDICAL', 'Schedule A', '1', 'Medical and dental expenses', '484', 'deduction', 1, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (2, 'SCH_A_STATE_LOCAL_TAX', 'Schedule A', '5a', 'State and local income or sales taxes', '275', 'deduction', 2, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (3, 'SCH_A_REAL_ESTATE_TAX', 'Schedule A', '5b', 'State and local real estate taxes', '276', 'deduction', 3, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (4, 'SCH_A_PERSONAL_PROPERTY_TAX', 'Schedule A', '5c', 'State and local personal property taxes', '535', 'deduction', 4, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (5, 'SCH_A_MORTGAGE_INTEREST', 'Schedule A', '8a', 'Home mortgage interest (Form 1098)', '283', 'deduction', 5, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (6, 'SCH_A_CHARITY_CASH', 'Schedule A', '11', 'Gifts to charity by cash or check', '280', 'deduction', 6, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (7, 'SCH_A_CHARITY_NONCASH', 'Schedule A', '12', 'Gifts to charity other than cash', '485', 'deduction', 7, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (8, 'SCH_C_GROSS_RECEIPTS', 'Schedule C', '1', 'Gross receipts or sales', '293', 'business_income', 8, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (9, 'SCH_C_ADVERTISING', 'Schedule C', '8', 'Advertising', '304', 'business_expense', 9, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (10, 'SCH_C_CAR_TRUCK', 'Schedule C', '9', 'Car and truck expenses', '306', 'business_expense', 10, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (11, 'SCH_C_COMMISSIONS', 'Schedule C', '10', 'Commissions and fees', '307', 'business_expense', 11, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (12, 'SCH_C_CONTRACT_LABOR', 'Schedule C', '11', 'Contract labor', '685', 'business_expense', 12, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (13, 'SCH_C_INSURANCE', 'Schedule C', '15', 'Insurance (other than health)', '310', 'business_expense', 13, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (14, 'SCH_C_INTEREST_OTHER', 'Schedule C', '16b', 'Interest (other)', '312', 'business_expense', 14, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (15, 'SCH_C_LEGAL_PROFESSIONAL', 'Schedule C', '17', 'Legal and professional services', '298', 'business_expense', 15, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (16, 'SCH_C_OFFICE', 'Schedule C', '18', 'Office expense', '313', 'business_expense', 16, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (17, 'SCH_C_RENT_OTHER', 'Schedule C', '20b', 'Rent or lease (other business property)', '300', 'business_expense', 17, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (18, 'SCH_C_REPAIRS', 'Schedule C', '21', 'Repairs and maintenance', '315', 'business_expense', 18, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (19, 'SCH_C_SUPPLIES', 'Schedule C', '22', 'Supplies', '301', 'business_expense', 19, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (20, 'SCH_C_TAXES_LICENSES', 'Schedule C', '23', 'Taxes and licenses', '316', 'business_expense', 20, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (21, 'SCH_C_TRAVEL', 'Schedule C', '24a', 'Travel', '317', 'business_expense', 21, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (22, 'SCH_C_MEALS', 'Schedule C', '24b', 'Deductible meals', '294', 'business_expense', 22, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (23, 'SCH_C_UTILITIES', 'Schedule C', '25', 'Utilities', '318', 'business_expense', 23, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (24, 'SCH_C_OTHER', 'Schedule C', '27a', 'Other expenses', '302', 'business_expense', 24, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (25, 'W2_WAGES', 'Form W-2', NULL, 'Wages and salaries', '460', 'income', 25, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (26, 'F1099_INT', 'Form 1099-INT', NULL, 'Interest income', '287', 'income', 26, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (27, 'F1099_DIV', 'Form 1099-DIV', NULL, 'Dividend income', '286', 'income', 27, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (28, 'F1099_NEC', 'Form 1099-NEC/MISC', NULL, 'Nonemployee and miscellaneous income', '561', 'income', 28, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (29, 'HSA_CONTRIB', 'Form 8889', NULL, 'HSA contributions', NULL, 'info', 29, 0);
INSERT INTO "tax_lines" ("id", "code", "form", "line", "label", "txf_code", "kind", "sort_order", "archived") VALUES (30, 'HSA_DIST', 'Form 8889', NULL, 'HSA distributions (qualified medical)', NULL, 'info', 30, 0);
