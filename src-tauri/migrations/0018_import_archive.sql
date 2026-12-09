-- Archive of imported source files: where the copy lives under <book dir>/statements/
-- and its sha256 (task 01). Columns are NULL for imports made before archiving.
-- The runner (db.rs apply_migrations) sets PRAGMA user_version.
ALTER TABLE statement_imports ADD COLUMN archived_path TEXT NULL;
ALTER TABLE statement_imports ADD COLUMN archived_sha256 TEXT NULL;
ALTER TABLE import_log ADD COLUMN archived_path TEXT NULL;
ALTER TABLE import_log ADD COLUMN archived_sha256 TEXT NULL;
