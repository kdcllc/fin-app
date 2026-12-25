-- Per-module schema tracking. Every module's tables already exist in a book
-- upgraded through migrations 0001-0046, so every module is recorded as applied.
CREATE TABLE module_schema (
    module_id TEXT PRIMARY KEY,
    version INTEGER NOT NULL CHECK (version >= 1)
);

INSERT INTO module_schema (module_id, version) VALUES
    ('business', 1),
    ('investments', 1),
    ('data-brokers', 1);
