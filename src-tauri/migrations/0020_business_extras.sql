-- Business invoicing extras (task 01, final schema; later tasks never edit this file).
-- Money = INTEGER cents, rates = INTEGER basis points (*_bp), quantities and hours =
-- INTEGER thousandths (quantity_milli, hours_milli). No floating-point or binary columns.
-- The runner (db.rs apply_migrations) sets PRAGMA user_version.

CREATE TABLE estimates (
    id INTEGER PRIMARY KEY,
    business_id INTEGER NOT NULL REFERENCES businesses (id),
    customer_id INTEGER NOT NULL REFERENCES customers (id),
    number TEXT NULL,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'accepted', 'declined')),
    issue_date TEXT NULL,
    valid_until TEXT NULL,
    period_start TEXT NULL,
    period_end TEXT NULL,
    hourly_rate_cents INTEGER NULL CHECK (hourly_rate_cents IS NULL OR hourly_rate_cents >= 0),
    tax_rate_bp INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bp >= 0),
    discount_kind TEXT NOT NULL DEFAULT 'none' CHECK (discount_kind IN ('none', 'percent', 'amount')),
    discount_value INTEGER NOT NULL DEFAULT 0,
    subtotal_cents INTEGER NOT NULL DEFAULT 0,
    discount_cents INTEGER NOT NULL DEFAULT 0,
    tax_cents INTEGER NOT NULL DEFAULT 0,
    total_cents INTEGER NOT NULL DEFAULT 0,
    notes TEXT,
    terms_text TEXT,
    converted_invoice_id INTEGER NULL REFERENCES invoices (id) ON DELETE SET NULL,
    sent_at TEXT NULL,
    accepted_at TEXT NULL,
    declined_at TEXT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX idx_estimates_business_number
    ON estimates (business_id, number) WHERE number IS NOT NULL;
CREATE INDEX idx_estimates_business_status ON estimates (business_id, status);
CREATE INDEX idx_estimates_customer ON estimates (customer_id);
CREATE INDEX idx_estimates_converted_invoice ON estimates (converted_invoice_id);

CREATE TABLE estimate_lines (
    id INTEGER PRIMARY KEY,
    estimate_id INTEGER NOT NULL REFERENCES estimates (id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL CHECK (kind IN ('hourly', 'item', 'expense')),
    service_date TEXT NULL,
    description TEXT NOT NULL DEFAULT '',
    quantity_milli INTEGER NOT NULL,
    unit_price_cents INTEGER NOT NULL,
    amount_cents INTEGER NOT NULL,
    taxable INTEGER NOT NULL DEFAULT 1 CHECK (taxable IN (0, 1))
);

CREATE INDEX idx_estimate_lines_estimate ON estimate_lines (estimate_id);

CREATE TABLE estimate_custom_fields (
    id INTEGER PRIMARY KEY,
    estimate_id INTEGER NOT NULL REFERENCES estimates (id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    value TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    print_on_invoice INTEGER NOT NULL DEFAULT 1 CHECK (print_on_invoice IN (0, 1))
);

CREATE INDEX idx_estimate_custom_fields_estimate ON estimate_custom_fields (estimate_id);

CREATE TABLE estimate_documents (
    id INTEGER PRIMARY KEY,
    estimate_id INTEGER NOT NULL REFERENCES estimates (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('pdf', 'xlsx')),
    archived_path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    spec_sha256 TEXT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_estimate_documents_estimate ON estimate_documents (estimate_id);

-- Created before the invoices ALTER below, which references it.
CREATE TABLE recurring_schedules (
    id INTEGER PRIMARY KEY,
    business_id INTEGER NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    customer_id INTEGER NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
    source_invoice_id INTEGER NOT NULL REFERENCES invoices (id) ON DELETE CASCADE,
    frequency TEXT NOT NULL CHECK (frequency IN ('weekly', 'biweekly', 'monthly')),
    next_run_date TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    last_generated_invoice_id INTEGER NULL REFERENCES invoices (id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_recurring_schedules_business ON recurring_schedules (business_id, active);
CREATE INDEX idx_recurring_schedules_customer ON recurring_schedules (customer_id);
CREATE INDEX idx_recurring_schedules_source_invoice ON recurring_schedules (source_invoice_id);
CREATE INDEX idx_recurring_schedules_last_generated ON recurring_schedules (last_generated_invoice_id);

CREATE TABLE time_entries (
    id INTEGER PRIMARY KEY,
    business_id INTEGER NOT NULL REFERENCES businesses (id),
    customer_id INTEGER NOT NULL REFERENCES customers (id),
    work_date TEXT NOT NULL,
    hours_milli INTEGER NOT NULL CHECK (hours_milli > 0),
    description TEXT NOT NULL DEFAULT '',
    rate_cents INTEGER NULL CHECK (rate_cents IS NULL OR rate_cents >= 0),
    invoice_id INTEGER NULL REFERENCES invoices (id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_time_entries_customer_date ON time_entries (customer_id, work_date);
CREATE INDEX idx_time_entries_business ON time_entries (business_id);
CREATE INDEX idx_time_entries_invoice ON time_entries (invoice_id);

CREATE TABLE invoice_reminders (
    id INTEGER PRIMARY KEY,
    invoice_id INTEGER NOT NULL REFERENCES invoices (id) ON DELETE CASCADE,
    reminded_at TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT 'email' CHECK (channel IN ('email')),
    note TEXT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_invoice_reminders_invoice ON invoice_reminders (invoice_id, reminded_at);

CREATE TABLE customer_1099 (
    customer_id INTEGER NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
    year INTEGER NOT NULL CHECK (year BETWEEN 1900 AND 2200),
    reported_cents INTEGER NOT NULL CHECK (reported_cents >= 0),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (customer_id, year)
);

ALTER TABLE businesses ADD COLUMN estimate_number_pattern TEXT NOT NULL DEFAULT 'Q-{YYYY}{SEQ:4}';
ALTER TABLE businesses ADD COLUMN estimate_next_seq INTEGER NOT NULL DEFAULT 1 CHECK (estimate_next_seq >= 1);
ALTER TABLE businesses ADD COLUMN estimate_seq_year INTEGER NULL;
ALTER TABLE businesses ADD COLUMN estimate_valid_days INTEGER NOT NULL DEFAULT 30 CHECK (estimate_valid_days >= 0);
ALTER TABLE businesses ADD COLUMN invoice_email_subject TEXT NULL;
ALTER TABLE businesses ADD COLUMN invoice_email_body TEXT NULL;
ALTER TABLE businesses ADD COLUMN reminder_email_subject TEXT NULL;
ALTER TABLE businesses ADD COLUMN reminder_email_body TEXT NULL;
ALTER TABLE businesses ADD COLUMN estimate_email_subject TEXT NULL;
ALTER TABLE businesses ADD COLUMN estimate_email_body TEXT NULL;
ALTER TABLE businesses ADD COLUMN late_fee_kind TEXT NOT NULL DEFAULT 'none' CHECK (late_fee_kind IN ('none', 'percent', 'flat'));
ALTER TABLE businesses ADD COLUMN late_fee_value INTEGER NOT NULL DEFAULT 0 CHECK (late_fee_value >= 0);
ALTER TABLE businesses ADD COLUMN late_fee_after_days INTEGER NOT NULL DEFAULT 30 CHECK (late_fee_after_days >= 0);

ALTER TABLE customers ADD COLUMN late_fee_override INTEGER NOT NULL DEFAULT 0 CHECK (late_fee_override IN (0, 1));
ALTER TABLE customers ADD COLUMN late_fee_kind TEXT NULL CHECK (late_fee_kind IS NULL OR late_fee_kind IN ('none', 'percent', 'flat'));
ALTER TABLE customers ADD COLUMN late_fee_value INTEGER NULL CHECK (late_fee_value IS NULL OR late_fee_value >= 0);
ALTER TABLE customers ADD COLUMN late_fee_after_days INTEGER NULL CHECK (late_fee_after_days IS NULL OR late_fee_after_days >= 0);

ALTER TABLE invoices ADD COLUMN recurring_schedule_id INTEGER NULL REFERENCES recurring_schedules (id) ON DELETE SET NULL;
ALTER TABLE invoices ADD COLUMN late_fee_for_invoice_id INTEGER NULL REFERENCES invoices (id) ON DELETE SET NULL;

CREATE INDEX idx_invoices_recurring_schedule ON invoices (recurring_schedule_id);
CREATE INDEX idx_invoices_late_fee_for ON invoices (late_fee_for_invoice_id);
