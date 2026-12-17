-- Migration 27 — merged categories (goal manage-entities-redesign, task 01).
--
-- A row says "this closed category was merged into that one": imports that find the closed
-- source follow the row to the target. No data is moved or changed.
CREATE TABLE category_merges (
    source_id INTEGER PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
    target_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    CHECK (source_id <> target_id)
);

CREATE INDEX idx_category_merges_target ON category_merges (target_id);
