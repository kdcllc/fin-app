-- Bills and insurance documents (goal bills-insurance-documents, task 01; never edited later).
-- Money = INTEGER cents. File paths are relative to the book folder, forward slashes.
-- Page text lives in document_pages with an FTS5 external-content index kept in sync by triggers.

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
);

CREATE TABLE bills (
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
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (payee_id, period)
);

CREATE INDEX idx_bills_period ON bills (period);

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

CREATE INDEX idx_bill_documents_path ON bill_documents (archived_path);

CREATE TABLE bill_payment_links (
    id INTEGER PRIMARY KEY,
    bill_id INTEGER NOT NULL REFERENCES bills (id) ON DELETE CASCADE,
    transaction_id INTEGER NOT NULL REFERENCES transactions (id) ON DELETE CASCADE,
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    source TEXT NOT NULL CHECK (source IN ('match', 'manual')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (bill_id, transaction_id)
);

CREATE INDEX idx_bill_payment_links_txn ON bill_payment_links (transaction_id);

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

CREATE INDEX idx_insurance_documents_path ON insurance_documents (archived_path);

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

-- Deleting a document (directly or by cascade) deletes its page text.
CREATE TRIGGER bill_documents_ad AFTER DELETE ON bill_documents BEGIN
    DELETE FROM document_pages WHERE owner = 'bill' AND document_id = old.id;
END;

CREATE TRIGGER insurance_documents_ad AFTER DELETE ON insurance_documents BEGIN
    DELETE FROM document_pages WHERE owner = 'insurance' AND document_id = old.id;
END;
