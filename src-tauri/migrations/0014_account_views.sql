CREATE TABLE account_views (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) BETWEEN 1 AND 80),
  criteria_json TEXT NOT NULL,
  sort_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE account_view_state (
  scope TEXT PRIMARY KEY CHECK (scope IN ('accounts_page')),
  view_ref TEXT NOT NULL,      -- "preset:<AccountViewPresetId>" or "saved:<id>"
  sort_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
