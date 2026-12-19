-- Migration 29 — donated invoices (goal donated-invoices, task 01).
--
-- 1. invoice_donations: a credit note (stored with credit_reason = 'credit') that records
--    donated services, with its giver (personal, or a business of the book). Record only: no
--    ledger transaction is posted for a donation.
-- 2. donation_expenses: existing ledger transactions (out-of-pocket costs) linked to a donation.
-- No other table is altered; the invoices.credit_reason CHECK is untouched.
CREATE TABLE invoice_donations (
    credit_note_id INTEGER PRIMARY KEY REFERENCES invoices (id) ON DELETE CASCADE,
    giver TEXT NOT NULL CHECK (giver IN ('personal', 'business')),
    giver_business_id INTEGER NULL REFERENCES businesses (id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    CHECK ((giver = 'business') = (giver_business_id IS NOT NULL))
);

CREATE TABLE donation_expenses (
    credit_note_id INTEGER NOT NULL
        REFERENCES invoice_donations (credit_note_id) ON DELETE CASCADE,
    transaction_id INTEGER NOT NULL REFERENCES transactions (id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (credit_note_id, transaction_id)
);

CREATE INDEX idx_donation_expenses_transaction ON donation_expenses (transaction_id);
