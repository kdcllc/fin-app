-- Migration 39 — data-broker removal module foundation (goal data-brokers-foundation, task 01).
--
-- Adds four tables: household members with consent, per-book settings, the Outlook sign-in of
-- the module, and a record of every letter sent. Every change is additive: new tables only; no
-- existing table or row changes. None of these tables is exposed to the read-only AI copy.
-- JSON columns hold arrays or objects as text. The letter body is never stored.

CREATE TABLE privacy_members (
    id INTEGER PRIMARY KEY,
    full_name TEXT NOT NULL CHECK (length(full_name) > 0),
    other_names TEXT NOT NULL DEFAULT '[]',
    birth_year INTEGER CHECK (birth_year IS NULL OR birth_year BETWEEN 1800 AND 2200),
    addresses TEXT NOT NULL DEFAULT '[]',
    phones TEXT NOT NULL DEFAULT '[]',
    emails TEXT NOT NULL DEFAULT '[]',
    relatives TEXT NOT NULL DEFAULT '[]',
    consent TEXT NOT NULL CHECK (consent IN ('self', 'agreed', 'guardian', 'none')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
);

-- At most one row per book; a missing row means every default below.
CREATE TABLE privacy_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    residence_state TEXT CHECK (
        residence_state IS NULL
        OR (length(residence_state) = 2 AND residence_state = upper(residence_state)
            AND residence_state NOT GLOB '*[^A-Z]*')
    ),
    letter_intro TEXT,
    letter_closing TEXT,
    disabled_brokers TEXT NOT NULL DEFAULT '[]',
    enabled_brokers TEXT NOT NULL DEFAULT '[]',
    include_default_off INTEGER NOT NULL DEFAULT 1 CHECK (include_default_off IN (0, 1)),
    daily_cap INTEGER NOT NULL DEFAULT 10 CHECK (daily_cap BETWEEN 1 AND 50)
);

-- The module's Outlook sign-in, shared through the book like `outlook_connections`.
CREATE TABLE privacy_outlook (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    connection_id TEXT NOT NULL UNIQUE,
    address TEXT NOT NULL,
    name TEXT,
    refresh_token TEXT,
    token_updated_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE privacy_letters (
    id INTEGER PRIMARY KEY,
    member_id INTEGER NOT NULL REFERENCES privacy_members (id) ON DELETE RESTRICT,
    broker_id TEXT NOT NULL CHECK (length(broker_id) > 0),
    kind TEXT NOT NULL CHECK (kind IN ('direct')),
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
