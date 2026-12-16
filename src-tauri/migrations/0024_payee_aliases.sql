-- Migration 24 — payee aliases (goal import-matching-ask-files, task 01).
--
-- The book remembers that a statement name (normalized to a key) means a payee.
-- Deleting the payee removes its aliases; merging re-points them (repository).

CREATE TABLE payee_aliases (
    alias_key TEXT PRIMARY KEY CHECK (length(alias_key) > 0),
    payee_id INTEGER NOT NULL REFERENCES payees(id) ON DELETE CASCADE,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_payee_aliases_payee_id ON payee_aliases(payee_id);
