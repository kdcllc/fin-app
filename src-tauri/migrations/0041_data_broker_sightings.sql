-- Migration 41 — data-broker sightings, search passes, import log (goal data-brokers-sightings,
-- task 01). Purely additive: new tables, plus new columns on privacy_settings and
-- privacy_letters (ALTER TABLE ... ADD COLUMN, no rebuild).
-- A sighting is a listing of a person on a broker's site: only a URL and a label, never page text.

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
CREATE INDEX privacy_sightings_member ON privacy_sightings (member_id);

-- One row per person per "Search now"; error_code NULL = the search worked.
CREATE TABLE privacy_searches (
    id INTEGER PRIMARY KEY,
    member_id INTEGER NOT NULL REFERENCES privacy_members (id) ON DELETE CASCADE,
    searched_at TEXT NOT NULL,
    hits INTEGER NOT NULL CHECK (hits >= 0),
    error_code TEXT
);
CREATE INDEX privacy_searches_member_time ON privacy_searches (member_id, searched_at);

-- One row per import from the standalone project's export folder; the report is JSON.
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

ALTER TABLE privacy_settings ADD COLUMN sightings_enabled INTEGER NOT NULL DEFAULT 0
    CHECK (sightings_enabled IN (0, 1));
ALTER TABLE privacy_settings ADD COLUMN sightings_notice_at TEXT;

ALTER TABLE privacy_letters ADD COLUMN closed_at TEXT;
ALTER TABLE privacy_letters ADD COLUMN imported INTEGER NOT NULL DEFAULT 0
    CHECK (imported IN (0, 1));
