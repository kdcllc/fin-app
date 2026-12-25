-- The reviewed data-broker catalog overlay (layered over the shipped list) and the history of
-- catalog refreshes. Purely additive.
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
