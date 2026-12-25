-- Migration 44 — drop the 'guardian' consent from data-broker household members (goal
-- broker-letters-match-upstream, task 01).
--
-- Removal letters for minors are gone: the letters follow the standalone project they were
-- modeled on (gary23w/f-ck_data_brokers), which writes only for adults acting for themselves.
-- `privacy_members.consent` now accepts only 'self', 'agreed' and 'none'. SQLite cannot change a
-- CHECK in place, so the table is rebuilt (foreign keys are OFF while migrations run and
-- `foreign_key_check` must be clean afterwards); every row keeps its id and every other value.
-- Former 'guardian' members become 'none'. Their queued letters are marked failed with
-- 'no_consent' first (while those members can still be told apart), so nothing stays stuck in
-- the queue; sent and failed letters are untouched. The table has no index or trigger.

UPDATE privacy_letters
SET state = 'failed', error_code = 'no_consent'
WHERE state = 'queued'
  AND member_id IN (SELECT id FROM privacy_members WHERE consent = 'guardian');

CREATE TABLE privacy_members_new (
    id INTEGER PRIMARY KEY,
    full_name TEXT NOT NULL CHECK (length(full_name) > 0),
    other_names TEXT NOT NULL DEFAULT '[]',
    birth_year INTEGER CHECK (birth_year IS NULL OR birth_year BETWEEN 1800 AND 2200),
    addresses TEXT NOT NULL DEFAULT '[]',
    phones TEXT NOT NULL DEFAULT '[]',
    emails TEXT NOT NULL DEFAULT '[]',
    relatives TEXT NOT NULL DEFAULT '[]',
    consent TEXT NOT NULL CHECK (consent IN ('self', 'agreed', 'none')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
);

INSERT INTO privacy_members_new
    (id, full_name, other_names, birth_year, addresses, phones, emails, relatives, consent,
     created_at, archived)
SELECT id, full_name, other_names, birth_year, addresses, phones, emails, relatives,
       CASE consent WHEN 'guardian' THEN 'none' ELSE consent END,
       created_at, archived
FROM privacy_members;

DROP TABLE privacy_members;
ALTER TABLE privacy_members_new RENAME TO privacy_members;
