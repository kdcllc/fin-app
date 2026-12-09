-- Migration 15 — chat history, tax lines, and read-only v_ai_* views
-- (goal local-llm-agent, task 02). Additive only: no existing table is altered,
-- nothing writes at open time beyond the tax_lines seed, no triggers.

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
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (message_id, seq)
);
CREATE INDEX idx_chat_tool_calls_message ON chat_tool_calls(message_id);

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
CREATE INDEX idx_account_tax_lines_tax_line ON account_tax_lines(tax_line_id);

INSERT INTO tax_lines (code, form, line, label, kind, sort_order) VALUES
  ('SCH_A_MEDICAL', 'Schedule A', '1', 'Medical and dental expenses', 'deduction', 1),
  ('SCH_A_STATE_LOCAL_TAX', 'Schedule A', '5a', 'State and local income or sales taxes', 'deduction', 2),
  ('SCH_A_REAL_ESTATE_TAX', 'Schedule A', '5b', 'State and local real estate taxes', 'deduction', 3),
  ('SCH_A_PERSONAL_PROPERTY_TAX', 'Schedule A', '5c', 'State and local personal property taxes', 'deduction', 4),
  ('SCH_A_MORTGAGE_INTEREST', 'Schedule A', '8a', 'Home mortgage interest (Form 1098)', 'deduction', 5),
  ('SCH_A_CHARITY_CASH', 'Schedule A', '11', 'Gifts to charity by cash or check', 'deduction', 6),
  ('SCH_A_CHARITY_NONCASH', 'Schedule A', '12', 'Gifts to charity other than cash', 'deduction', 7),
  ('SCH_C_GROSS_RECEIPTS', 'Schedule C', '1', 'Gross receipts or sales', 'business_income', 8),
  ('SCH_C_ADVERTISING', 'Schedule C', '8', 'Advertising', 'business_expense', 9),
  ('SCH_C_CAR_TRUCK', 'Schedule C', '9', 'Car and truck expenses', 'business_expense', 10),
  ('SCH_C_COMMISSIONS', 'Schedule C', '10', 'Commissions and fees', 'business_expense', 11),
  ('SCH_C_CONTRACT_LABOR', 'Schedule C', '11', 'Contract labor', 'business_expense', 12),
  ('SCH_C_INSURANCE', 'Schedule C', '15', 'Insurance (other than health)', 'business_expense', 13),
  ('SCH_C_INTEREST_OTHER', 'Schedule C', '16b', 'Interest (other)', 'business_expense', 14),
  ('SCH_C_LEGAL_PROFESSIONAL', 'Schedule C', '17', 'Legal and professional services', 'business_expense', 15),
  ('SCH_C_OFFICE', 'Schedule C', '18', 'Office expense', 'business_expense', 16),
  ('SCH_C_RENT_OTHER', 'Schedule C', '20b', 'Rent or lease (other business property)', 'business_expense', 17),
  ('SCH_C_REPAIRS', 'Schedule C', '21', 'Repairs and maintenance', 'business_expense', 18),
  ('SCH_C_SUPPLIES', 'Schedule C', '22', 'Supplies', 'business_expense', 19),
  ('SCH_C_TAXES_LICENSES', 'Schedule C', '23', 'Taxes and licenses', 'business_expense', 20),
  ('SCH_C_TRAVEL', 'Schedule C', '24a', 'Travel', 'business_expense', 21),
  ('SCH_C_MEALS', 'Schedule C', '24b', 'Deductible meals', 'business_expense', 22),
  ('SCH_C_UTILITIES', 'Schedule C', '25', 'Utilities', 'business_expense', 23),
  ('SCH_C_OTHER', 'Schedule C', '27a', 'Other expenses', 'business_expense', 24),
  ('W2_WAGES', 'Form W-2', NULL, 'Wages and salaries', 'income', 25),
  ('F1099_INT', 'Form 1099-INT', NULL, 'Interest income', 'income', 26),
  ('F1099_DIV', 'Form 1099-DIV', NULL, 'Dividend income', 'income', 27),
  ('F1099_NEC', 'Form 1099-NEC/MISC', NULL, 'Nonemployee and miscellaneous income', 'income', 28),
  ('HSA_CONTRIB', 'Form 8889', NULL, 'HSA contributions', 'info', 29),
  ('HSA_DIST', 'Form 8889', NULL, 'HSA distributions (qualified medical)', 'info', 30);

-- Read-only reporting surface for the opt-in SQL tool.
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

CREATE VIEW v_ai_transactions AS
SELECT t.id AS id,
       t.date AS date,
       p.name AS payee,
       t.memo AS memo
FROM transactions t
LEFT JOIN payees p ON p.id = t.payee_id;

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
