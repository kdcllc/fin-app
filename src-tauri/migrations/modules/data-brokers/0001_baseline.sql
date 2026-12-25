-- Module baseline (version 1): data-brokers.
-- generated from migrations 0001-0047; do not edit; new changes go in a new numbered file.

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
, replies_checked_at TEXT, sightings_enabled INTEGER NOT NULL DEFAULT 0
    CHECK (sightings_enabled IN (0, 1)), sightings_notice_at TEXT);

CREATE TABLE privacy_outlook (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    connection_id TEXT NOT NULL UNIQUE,
    address TEXT NOT NULL,
    name TEXT,
    refresh_token TEXT,
    token_updated_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
, send_as TEXT);

CREATE TABLE "privacy_letters" (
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
    message_id TEXT, closed_at TEXT, imported INTEGER NOT NULL DEFAULT 0
    CHECK (imported IN (0, 1)),
    UNIQUE (member_id, broker_id, kind)
);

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

CREATE TABLE privacy_sightings (
    id INTEGER PRIMARY KEY,
    member_id INTEGER NOT NULL REFERENCES privacy_members (id) ON DELETE CASCADE,
    broker_id TEXT NOT NULL CHECK (length(broker_id) > 0),
    url TEXT NOT NULL CHECK (length(url) BETWEEN 1 AND 2048),
    label TEXT NOT NULL CHECK (label IN ('possible', 'likely', 'confirmed')),
    status TEXT NOT NULL CHECK (status IN ('seen', 'gone', 'back')),
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    misses INTEGER NOT NULL DEFAULT 0 CHECK (misses >= 0),
    UNIQUE (member_id, broker_id, url)
);

CREATE TABLE privacy_searches (
    id INTEGER PRIMARY KEY,
    member_id INTEGER NOT NULL REFERENCES privacy_members (id) ON DELETE CASCADE,
    searched_at TEXT NOT NULL,
    hits INTEGER NOT NULL CHECK (hits >= 0),
    error_code TEXT
);

CREATE TABLE privacy_imports (
    id INTEGER PRIMARY KEY,
    imported_at TEXT NOT NULL,
    people_added INTEGER NOT NULL DEFAULT 0 CHECK (people_added >= 0),
    people_replaced INTEGER NOT NULL DEFAULT 0 CHECK (people_replaced >= 0),
    people_kept INTEGER NOT NULL DEFAULT 0 CHECK (people_kept >= 0),
    letters_added INTEGER NOT NULL DEFAULT 0 CHECK (letters_added >= 0),
    letters_skipped INTEGER NOT NULL DEFAULT 0 CHECK (letters_skipped >= 0),
    not_imported INTEGER NOT NULL DEFAULT 0 CHECK (not_imported >= 0),
    report TEXT NOT NULL CHECK (json_valid(report))
);

CREATE TABLE privacy_sighting_dismissals (
    member_id INTEGER NOT NULL REFERENCES privacy_members (id) ON DELETE CASCADE,
    url TEXT NOT NULL CHECK (length(url) BETWEEN 1 AND 2048),
    broker_id TEXT NOT NULL CHECK (length(broker_id) > 0),
    label TEXT NOT NULL CHECK (label IN ('possible', 'likely', 'confirmed')),
    status TEXT NOT NULL CHECK (status IN ('seen', 'gone', 'back')),
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    dismissed_at TEXT NOT NULL,
    PRIMARY KEY (member_id, url)
);

CREATE TABLE "privacy_members" (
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

CREATE TABLE privacy_catalog_brokers (
    id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 253),
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 300),
    domain TEXT NOT NULL CHECK (length(domain) BETWEEN 1 AND 253),
    kind TEXT NOT NULL CHECK (kind IN ('people_search', 'registered_broker')),
    privacy_email TEXT CHECK (privacy_email IS NULL OR length(privacy_email) <= 320),
    opt_out_url TEXT CHECK (opt_out_url IS NULL OR length(opt_out_url) <= 2048),
    mail_domain TEXT CHECK (mail_domain IS NULL OR length(mail_domain) <= 253),
    tier TEXT NOT NULL CHECK (tier IN ('people_search', 'largest', 'other')),
    default_off INTEGER NOT NULL CHECK (default_off IN (0, 1)),
    hurdles TEXT NOT NULL DEFAULT '[]',
    aliases TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL CHECK (status IN ('active', 'unregistered')),
    updated_at TEXT NOT NULL
);

CREATE TABLE privacy_catalog_refreshes (
    id INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL,
    source_url TEXT NOT NULL CHECK (length(source_url) <= 2048),
    registry_dates TEXT NOT NULL,
    added INTEGER NOT NULL CHECK (added >= 0),
    removed INTEGER NOT NULL CHECK (removed >= 0),
    changed INTEGER NOT NULL CHECK (changed >= 0),
    reactivated INTEGER NOT NULL CHECK (reactivated >= 0),
    unchanged INTEGER NOT NULL CHECK (unchanged >= 0),
    skipped INTEGER NOT NULL CHECK (skipped >= 0)
);

CREATE INDEX idx_privacy_replies_letter ON privacy_replies (letter_id);

CREATE INDEX privacy_sightings_member ON privacy_sightings (member_id);

CREATE INDEX privacy_searches_member_time ON privacy_searches (member_id, searched_at);
