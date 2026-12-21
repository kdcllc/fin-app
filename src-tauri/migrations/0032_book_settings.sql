-- Settings that travel with the book, so every computer that opens it sees the same values:
-- default year, backup preferences (including the last backup time), and theme/density.
-- One row per key; `value` is JSON text (no money). Per-computer settings (book location,
-- AI assistant, window state) stay in the app's own settings file. Outlook keeps its own
-- tables (migration 0030).

CREATE TABLE book_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
