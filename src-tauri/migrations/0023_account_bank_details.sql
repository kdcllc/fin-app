-- Migration 23 — account bank details (goal account-details, task 01).
--
-- One optional row per ASSET/LIABILITY account holding the bank's contact and
-- routing information. SECURITY NOTE: these values (routing and account numbers
-- included) are stored UNENCRYPTED in the book, exactly like the rest of the book.
-- They must NEVER be added to any `v_ai_*` view, so the assistant can never read them.
-- Deleting the account removes its row. A row with every column NULL is never kept
-- (the repository deletes it).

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
