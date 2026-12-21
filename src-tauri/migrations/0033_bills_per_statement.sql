-- Migration 33 — several bills for one payee in one month (goal shared-book-recovery, task 03).
-- A payee billed twice in a month (two statements on different days) needs two bills, each with
-- its own statement date, amount due, due date, documents and payments, so `bills` loses
-- UNIQUE (payee_id, period). SQLite cannot drop a constraint in place, so the table is rebuilt
-- (12-step procedure; foreign keys are OFF while migrations run and `foreign_key_check` must be
-- clean). Every row keeps its id, so bill_documents, bill_payment_links and bill_match_ignores
-- keep pointing at the same bills. No document, link or file is touched.

CREATE TABLE bills_new (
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

INSERT INTO bills_new
    (id, payee_id, period, amount_due_cents, due_date, statement_date,
     insurance_policy_id, fields_reviewed, notes, created_at)
SELECT id, payee_id, period, amount_due_cents, due_date, statement_date,
       insurance_policy_id, fields_reviewed, notes, created_at
FROM bills;

DROP TABLE bills;
ALTER TABLE bills_new RENAME TO bills;

CREATE INDEX idx_bills_period ON bills (period);
CREATE INDEX idx_bills_payee_period ON bills (payee_id, period);
