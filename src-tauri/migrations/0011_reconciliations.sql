-- Account reconciliation sessions: one open session per account at a time.
CREATE TABLE reconciliations (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  statement_date TEXT NOT NULL,
  ending_balance_cents INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('in_progress','finished')),
  split_count INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE UNIQUE INDEX reconciliations_one_in_progress ON reconciliations(account_id) WHERE status = 'in_progress';

CREATE INDEX reconciliations_account ON reconciliations(account_id, status, statement_date);
