-- Listings the user marked "Not this person" (a wrong match). The listing leaves
-- privacy_sightings and is kept here as it was, so it can be restored; later search passes skip
-- its URL for that member. Purely additive.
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
