-- Outlook sending shared through the book: every computer that opens the book sees the same
-- application (client) ID and each business's connected account, and can send without signing in
-- again. The refresh token is copied here from the computer that signed in; each computer also
-- keeps a copy in its own password store. Anyone who can read the book can send as the account
-- until it is disconnected.

CREATE TABLE outlook_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  client_id TEXT
);

CREATE TABLE outlook_connections (
  business_id INTEGER PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  connection_id TEXT NOT NULL UNIQUE,
  address TEXT NOT NULL,
  name TEXT,
  refresh_token TEXT,
  token_updated_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
