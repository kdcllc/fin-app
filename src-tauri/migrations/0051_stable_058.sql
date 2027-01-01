-- Migration 51 — stable 0.58 schema contract.
-- (1) GnuCash push links become per book: a transaction may carry one link per book.
-- (2) Index on gnucash_push_links(push_id).
-- (3) statement_files records a failed month guess for the file's current content hash.
-- (4) FTS5 index over statement_chunks text, kept in sync by triggers.

-- 1. Per-book push links. Every existing link takes the book hash of its push row.
CREATE TABLE gnucash_push_links_new (
    transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    push_id INTEGER NOT NULL REFERENCES gnucash_pushes(id) ON DELETE CASCADE,
    book_path_hash TEXT NOT NULL,
    txn_guid TEXT NOT NULL CHECK (length(txn_guid) = 32),
    -- Hash of date, splits and amounts at push time (detects "changed since push").
    content_hash TEXT NOT NULL,
    PRIMARY KEY (transaction_id, book_path_hash),
    UNIQUE (book_path_hash, txn_guid)
);

INSERT INTO gnucash_push_links_new (transaction_id, push_id, book_path_hash, txn_guid, content_hash)
SELECT l.transaction_id, l.push_id, p.book_path_hash, l.txn_guid, l.content_hash
FROM gnucash_push_links l
JOIN gnucash_pushes p ON p.id = l.push_id;

DROP TABLE gnucash_push_links;
ALTER TABLE gnucash_push_links_new RENAME TO gnucash_push_links;

-- 2. Deleting a push cascades to its links; the index keeps that lookup cheap.
CREATE INDEX idx_gnucash_push_links_push ON gnucash_push_links(push_id);

-- 3. NULL = the month guess never failed; otherwise the sha256 it failed for.
ALTER TABLE statement_files ADD COLUMN month_guess_failed_hash TEXT NULL;

-- 4. Full-text index over statement chunk text (external-content FTS5).
CREATE VIRTUAL TABLE statement_chunks_fts USING fts5(
    text,
    content = 'statement_chunks',
    content_rowid = 'id'
);

INSERT INTO statement_chunks_fts (rowid, text) SELECT id, text FROM statement_chunks;

CREATE TRIGGER statement_chunks_ai AFTER INSERT ON statement_chunks BEGIN
    INSERT INTO statement_chunks_fts (rowid, text) VALUES (new.id, new.text);
END;

CREATE TRIGGER statement_chunks_ad AFTER DELETE ON statement_chunks BEGIN
    INSERT INTO statement_chunks_fts (statement_chunks_fts, rowid, text)
    VALUES ('delete', old.id, old.text);
END;

CREATE TRIGGER statement_chunks_au AFTER UPDATE ON statement_chunks BEGIN
    INSERT INTO statement_chunks_fts (statement_chunks_fts, rowid, text)
    VALUES ('delete', old.id, old.text);
    INSERT INTO statement_chunks_fts (rowid, text) VALUES (new.id, new.text);
END;
