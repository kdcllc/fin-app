-- Migration 34 — insurance policies are personal or business.
--
-- insurance_policies gains `owner`: 'personal' by default, so every existing policy stays
-- personal. No other table changes.
ALTER TABLE insurance_policies
    ADD COLUMN owner TEXT NOT NULL DEFAULT 'personal' CHECK (owner IN ('personal', 'business'));
