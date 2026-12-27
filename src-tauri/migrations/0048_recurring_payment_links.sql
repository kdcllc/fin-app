-- Remembers which recurring bill and month a recorded payment pays.
CREATE TABLE recurring_bill_payment_links (
    transaction_id INTEGER PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
    recurring_bill_id INTEGER NOT NULL REFERENCES recurring_bills(id) ON DELETE CASCADE,
    period TEXT NOT NULL CHECK (period GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
    created_at TEXT NOT NULL
);

CREATE INDEX idx_recurring_bill_payment_links_bill_period
    ON recurring_bill_payment_links (recurring_bill_id, period);
