-- Business UX + AI invoicing (task 01, final schema; later tasks never edit this file).
-- Per-customer invoice numbering scope and AI action state on chat tool calls.
-- The runner (db.rs apply_migrations) sets PRAGMA user_version.

ALTER TABLE businesses ADD COLUMN seq_scope TEXT NOT NULL DEFAULT 'business'
    CHECK (seq_scope IN ('business', 'customer'));

ALTER TABLE customers ADD COLUMN next_seq INTEGER NOT NULL DEFAULT 1 CHECK (next_seq >= 1);
ALTER TABLE customers ADD COLUMN seq_year INTEGER NULL;

ALTER TABLE chat_tool_calls ADD COLUMN action_status TEXT NULL
    CHECK (action_status IN ('pending', 'confirmed', 'cancelled', 'failed'));
ALTER TABLE chat_tool_calls ADD COLUMN action_result_json TEXT NULL;
ALTER TABLE chat_tool_calls ADD COLUMN action_updated_at TEXT NULL;
