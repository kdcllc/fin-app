-- Module baseline (version 1): business.
-- generated from migrations 0001-0047; do not edit; new changes go in a new numbered file.

CREATE TABLE business_deposit_accounts (
    business_id INTEGER NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES accounts (id),
    PRIMARY KEY (business_id, account_id)
);

CREATE TABLE customers (
    id INTEGER PRIMARY KEY,
    business_id INTEGER NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    company TEXT,
    billing_emails TEXT,
    address TEXT,
    phone TEXT,
    external_id TEXT,
    default_rate_cents INTEGER NULL CHECK (default_rate_cents IS NULL OR default_rate_cents >= 0),
    payment_terms_days INTEGER NULL,
    line_prefix TEXT,
    payer_match TEXT NULL,
    notes TEXT,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')), late_fee_override INTEGER NOT NULL DEFAULT 0 CHECK (late_fee_override IN (0, 1)), late_fee_kind TEXT NULL CHECK (late_fee_kind IS NULL OR late_fee_kind IN ('none', 'percent', 'flat')), late_fee_value INTEGER NULL CHECK (late_fee_value IS NULL OR late_fee_value >= 0), late_fee_after_days INTEGER NULL CHECK (late_fee_after_days IS NULL OR late_fee_after_days >= 0), next_seq INTEGER NOT NULL DEFAULT 1 CHECK (next_seq >= 1), seq_year INTEGER NULL,
    UNIQUE (business_id, name)
);

CREATE TABLE invoices (
    id INTEGER PRIMARY KEY,
    business_id INTEGER NOT NULL REFERENCES businesses (id),
    customer_id INTEGER NOT NULL REFERENCES customers (id),
    kind TEXT NOT NULL DEFAULT 'invoice' CHECK (kind IN ('invoice', 'credit_note')),
    number TEXT NULL,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'void')),
    issue_date TEXT,
    due_date TEXT,
    period_start TEXT NULL,
    period_end TEXT NULL,
    hourly_rate_cents INTEGER NULL,
    tax_rate_bp INTEGER NOT NULL DEFAULT 0,
    discount_kind TEXT NOT NULL DEFAULT 'none' CHECK (discount_kind IN ('none', 'percent', 'amount')),
    discount_value INTEGER NOT NULL DEFAULT 0,
    subtotal_cents INTEGER NOT NULL DEFAULT 0,
    discount_cents INTEGER NOT NULL DEFAULT 0,
    tax_cents INTEGER NOT NULL DEFAULT 0,
    total_cents INTEGER NOT NULL DEFAULT 0,
    notes TEXT,
    terms_text TEXT,
    credits_invoice_id INTEGER NULL REFERENCES invoices (id),
    credit_reason TEXT NULL CHECK (credit_reason IS NULL OR credit_reason IN ('credit', 'write_off')),
    source TEXT NOT NULL DEFAULT 'app' CHECK (source IN ('app', 'tracker_import', 'manual_backfill')),
    source_ref TEXT NULL,
    sent_at TEXT,
    voided_at TEXT,
    void_reason TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')), recurring_schedule_id INTEGER NULL REFERENCES recurring_schedules (id) ON DELETE SET NULL, late_fee_for_invoice_id INTEGER NULL REFERENCES invoices (id) ON DELETE SET NULL,
    CHECK ((kind = 'credit_note') = (credits_invoice_id IS NOT NULL))
);

CREATE TABLE custom_fields (
    id INTEGER PRIMARY KEY,
    business_id INTEGER NULL REFERENCES businesses (id) ON DELETE CASCADE,
    customer_id INTEGER NULL REFERENCES customers (id) ON DELETE CASCADE,
    invoice_id INTEGER NULL REFERENCES invoices (id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    value TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    print_on_invoice INTEGER NOT NULL DEFAULT 1 CHECK (print_on_invoice IN (0, 1)),
    CHECK (
        (business_id IS NOT NULL) + (customer_id IS NOT NULL) + (invoice_id IS NOT NULL) = 1
    )
);

CREATE TABLE invoice_lines (
    id INTEGER PRIMARY KEY,
    invoice_id INTEGER NOT NULL REFERENCES invoices (id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL CHECK (kind IN ('hourly', 'item', 'expense')),
    service_date TEXT NULL,
    description TEXT NOT NULL DEFAULT '',
    quantity_milli INTEGER NOT NULL,
    unit_price_cents INTEGER NOT NULL,
    amount_cents INTEGER NOT NULL,
    taxable INTEGER NOT NULL DEFAULT 1 CHECK (taxable IN (0, 1))
);

CREATE TABLE invoice_payments (
    id INTEGER PRIMARY KEY,
    invoice_id INTEGER NOT NULL REFERENCES invoices (id) ON DELETE CASCADE,
    transaction_id INTEGER NULL REFERENCES transactions (id) ON DELETE SET NULL,
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    paid_date TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('match', 'manual', 'tracker_import')),
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (invoice_id, transaction_id)
);

CREATE TABLE invoice_documents (
    id INTEGER PRIMARY KEY,
    invoice_id INTEGER NOT NULL REFERENCES invoices (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('pdf', 'xlsx', 'attachment')),
    archived_path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    original_name TEXT NULL,
    spec_sha256 TEXT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE invoice_deposit_ignores (
    transaction_id INTEGER PRIMARY KEY REFERENCES transactions (id) ON DELETE CASCADE,
    reason TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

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

CREATE TABLE estimate_custom_fields (
    id INTEGER PRIMARY KEY,
    estimate_id INTEGER NOT NULL REFERENCES estimates (id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    value TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    print_on_invoice INTEGER NOT NULL DEFAULT 1 CHECK (print_on_invoice IN (0, 1))
);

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

CREATE TABLE invoice_reminders (
    id INTEGER PRIMARY KEY,
    invoice_id INTEGER NOT NULL REFERENCES invoices (id) ON DELETE CASCADE,
    reminded_at TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT 'email' CHECK (channel IN ('email')),
    note TEXT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE customer_1099 (
    customer_id INTEGER NOT NULL REFERENCES customers (id) ON DELETE CASCADE,
    year INTEGER NOT NULL CHECK (year BETWEEN 1900 AND 2200),
    reported_cents INTEGER NOT NULL CHECK (reported_cents >= 0),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (customer_id, year)
);

CREATE TABLE business_accounts (
    account_id INTEGER PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
    business_id INTEGER NOT NULL REFERENCES businesses (id) ON DELETE CASCADE
);

CREATE TABLE business_transaction_overrides (
    transaction_id INTEGER PRIMARY KEY REFERENCES transactions (id) ON DELETE CASCADE,
    business_id INTEGER NULL REFERENCES businesses (id) ON DELETE CASCADE
);

CREATE TABLE business_tax_lines (
    business_id INTEGER NOT NULL REFERENCES businesses (id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    line_key TEXT NOT NULL,
    PRIMARY KEY (business_id, account_id)
);

CREATE TABLE business_category_rules (
    account_id INTEGER PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
    business_id INTEGER NULL REFERENCES businesses (id) ON DELETE CASCADE
);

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

CREATE UNIQUE INDEX idx_invoices_business_number
    ON invoices (business_id, number) WHERE number IS NOT NULL;

CREATE INDEX idx_invoices_business_status ON invoices (business_id, status);

CREATE INDEX idx_invoices_customer ON invoices (customer_id);

CREATE INDEX idx_invoice_lines_invoice ON invoice_lines (invoice_id);

CREATE INDEX idx_invoice_payments_transaction ON invoice_payments (transaction_id);

CREATE UNIQUE INDEX idx_estimates_business_number
    ON estimates (business_id, number) WHERE number IS NOT NULL;

CREATE INDEX idx_estimates_business_status ON estimates (business_id, status);

CREATE INDEX idx_estimates_customer ON estimates (customer_id);

CREATE INDEX idx_estimates_converted_invoice ON estimates (converted_invoice_id);

CREATE INDEX idx_estimate_lines_estimate ON estimate_lines (estimate_id);

CREATE INDEX idx_estimate_custom_fields_estimate ON estimate_custom_fields (estimate_id);

CREATE INDEX idx_estimate_documents_estimate ON estimate_documents (estimate_id);

CREATE INDEX idx_recurring_schedules_business ON recurring_schedules (business_id, active);

CREATE INDEX idx_recurring_schedules_customer ON recurring_schedules (customer_id);

CREATE INDEX idx_recurring_schedules_source_invoice ON recurring_schedules (source_invoice_id);

CREATE INDEX idx_recurring_schedules_last_generated ON recurring_schedules (last_generated_invoice_id);

CREATE INDEX idx_time_entries_customer_date ON time_entries (customer_id, work_date);

CREATE INDEX idx_time_entries_business ON time_entries (business_id);

CREATE INDEX idx_time_entries_invoice ON time_entries (invoice_id);

CREATE INDEX idx_invoice_reminders_invoice ON invoice_reminders (invoice_id, reminded_at);

CREATE INDEX idx_invoices_recurring_schedule ON invoices (recurring_schedule_id);

CREATE INDEX idx_invoices_late_fee_for ON invoices (late_fee_for_invoice_id);

CREATE INDEX idx_business_accounts_business ON business_accounts (business_id);

CREATE INDEX idx_business_transaction_overrides_business
    ON business_transaction_overrides (business_id);

CREATE INDEX idx_business_category_rules_business ON business_category_rules (business_id);

CREATE INDEX idx_donation_expenses_transaction ON donation_expenses (transaction_id);
