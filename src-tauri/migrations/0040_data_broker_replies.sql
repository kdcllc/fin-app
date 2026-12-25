-- Migration 40 — data-broker replies and follow-ups (goal data-brokers-replies, task 01).
--
-- `privacy_letters.kind` also accepts 'reminder' (a follow-up letter). SQLite cannot change a
-- CHECK in place, so the table is rebuilt (foreign keys are OFF while migrations run and
-- `foreign_key_check` must be clean afterwards); every row keeps its id. Then the table of
-- mailbox replies is created, and the settings remember when replies were last checked.
-- Replies hold only a short visible-text excerpt, never a full mail body.

CREATE TABLE privacy_letters_new (
    id INTEGER PRIMARY KEY,
    member_id INTEGER NOT NULL REFERENCES privacy_members (id) ON DELETE RESTRICT,
    broker_id TEXT NOT NULL CHECK (length(broker_id) > 0),
    kind TEXT NOT NULL CHECK (kind IN ('direct', 'reminder')),
    recipient TEXT NOT NULL,
    subject TEXT NOT NULL,
    legal_basis TEXT NOT NULL CHECK (legal_basis IN ('ccpa', 'state_privacy_law', 'voluntary')),
    law_state TEXT,
    state TEXT NOT NULL CHECK (state IN ('queued', 'sent', 'failed')),
    error_code TEXT,
    queued_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    sent_at TEXT,
    due_at TEXT,
    message_id TEXT,
    UNIQUE (member_id, broker_id, kind)
);

INSERT INTO privacy_letters_new
    (id, member_id, broker_id, kind, recipient, subject, legal_basis, law_state, state,
     error_code, queued_at, sent_at, due_at, message_id)
SELECT id, member_id, broker_id, kind, recipient, subject, legal_basis, law_state, state,
       error_code, queued_at, sent_at, due_at, message_id
FROM privacy_letters;

DROP TABLE privacy_letters;
ALTER TABLE privacy_letters_new RENAME TO privacy_letters;

CREATE TABLE privacy_replies (
    id INTEGER PRIMARY KEY,
    -- The mail's internet message id, else the Graph id.
    message_key TEXT NOT NULL UNIQUE,
    -- NULL = not matched to a letter.
    letter_id INTEGER REFERENCES privacy_letters (id) ON DELETE SET NULL,
    -- NULL = unknown sender.
    broker_id TEXT,
    received_at TEXT NOT NULL,
    sender TEXT NOT NULL,
    subject TEXT NOT NULL,
    category TEXT NOT NULL CHECK (
        category IN ('done', 'needs_info', 'confirm_link', 'refused', 'no_record',
                     'acknowledged', 'auto_reply', 'needs_review')
    ),
    decided_by TEXT NOT NULL CHECK (decided_by IN ('rules', 'model', 'none')),
    authenticated INTEGER NOT NULL CHECK (authenticated IN (0, 1)),
    -- Only an allowed confirmation link.
    link_url TEXT,
    -- Visible text, at most 2000 characters.
    excerpt TEXT NOT NULL CHECK (length(excerpt) <= 2000),
    -- Set when the owner marked the reply handled.
    handled_at TEXT,
    checked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE INDEX idx_privacy_replies_letter ON privacy_replies (letter_id);

ALTER TABLE privacy_settings ADD COLUMN replies_checked_at TEXT;
