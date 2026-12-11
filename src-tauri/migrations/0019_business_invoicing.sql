-- Business invoicing (task 01, final schema; later tasks never edit this file).
-- Money = INTEGER cents, rates = INTEGER basis points (*_bp), quantities = INTEGER
-- thousandths (quantity_milli). No floating-point or binary columns: the logo is
-- stored as base64 TEXT. The runner (db.rs apply_migrations) sets PRAGMA user_version.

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
);

CREATE UNIQUE INDEX idx_businesses_single_default ON businesses (is_default) WHERE is_default = 1;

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
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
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
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    CHECK ((kind = 'credit_note') = (credits_invoice_id IS NOT NULL))
);

CREATE UNIQUE INDEX idx_invoices_business_number
    ON invoices (business_id, number) WHERE number IS NOT NULL;
CREATE INDEX idx_invoices_business_status ON invoices (business_id, status);
CREATE INDEX idx_invoices_customer ON invoices (customer_id);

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

CREATE INDEX idx_invoice_lines_invoice ON invoice_lines (invoice_id);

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

CREATE INDEX idx_invoice_payments_transaction ON invoice_payments (transaction_id);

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
