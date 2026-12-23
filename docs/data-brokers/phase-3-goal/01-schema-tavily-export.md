# Task 01: Schema 0041, Tavily search and key commands, export-folder reader

## Objective

The book can hold sightings, search passes, an import log, the sightings switch and
imported/closed letters (migration 0041). Rust can store a Tavily API key in the OS
password store, run one Tavily search (POST only, no redirects, capped), and read a
chosen source-export folder read-only with size limits. A typed TypeScript wrapper
(`src/data-brokers-ipc.ts`) and an IPC fixture pin the contract every later task uses.

## Dependencies

- none

```yaml
# --- task ownership contract ---
writes:
  - src-tauri/migrations/0041_data_broker_sightings.sql
  - src-tauri/src/db.rs
  - src-tauri/src/data_brokers.rs
  - src-tauri/src/data_brokers_ipc_tests.rs
  - src-tauri/src/lib.rs
  - src/data-brokers-ipc.ts
  - tests/fixtures/data-brokers-ipc.json
  - tests/data-brokers-ipc.test.ts
reads:
  - src-tauri/migrations/0039_data_brokers.sql
  - src-tauri/migrations/0040_data_broker_replies.sql
  - src-tauri/src/price_quotes.rs        # key_status/set_key/clear_key pattern over SecretStore
  - src-tauri/src/outlook_store.rs       # SecretStore, KeyringStore, MemoryStore (tests)
  - src-tauri/src/outlook.rs             # HTTP client, no-redirect, mock-HTTP test pattern
  - src-tauri/src/outlook_ipc_tests.rs   # fixture-contract test pattern
  - data-broker-removal/src/dbr/search/tavily.py   # request shape (code only)
depends_on: []
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: full   # contract task: schema + IPC shapes consumed by tasks 02-05; security surface (secret, outside service)
```

## Requirements (exhaustive — the evaluator verifies every item)

### Migration `0041_data_broker_sightings.sql` (new; 0039/0040 untouched)

- [ ] `privacy_sightings`: `id INTEGER PRIMARY KEY`; `member_id INTEGER NOT NULL REFERENCES privacy_members (id) ON DELETE CASCADE`; `broker_id TEXT NOT NULL CHECK (length(broker_id) > 0)`; `url TEXT NOT NULL CHECK (length(url) BETWEEN 1 AND 2048)`; `label TEXT NOT NULL CHECK (label IN ('possible','likely','confirmed'))`; `status TEXT NOT NULL CHECK (status IN ('seen','gone','back'))`; `first_seen_at TEXT NOT NULL`; `last_seen_at TEXT NOT NULL`; `misses INTEGER NOT NULL DEFAULT 0 CHECK (misses >= 0)`; `UNIQUE (member_id, broker_id, url)`; index on `member_id`.
- [ ] `privacy_searches` (one row per person per Search now): `id`; `member_id … REFERENCES privacy_members (id) ON DELETE CASCADE`; `searched_at TEXT NOT NULL`; `hits INTEGER NOT NULL CHECK (hits >= 0)`; `error_code TEXT` (null = ok); index on `(member_id, searched_at)`.
- [ ] `privacy_imports`: `id`; `imported_at TEXT NOT NULL`; `people_added`, `people_replaced`, `people_kept`, `letters_added`, `letters_skipped`, `not_imported` (each `INTEGER NOT NULL DEFAULT 0 CHECK (… >= 0)`); `report TEXT NOT NULL CHECK (json_valid(report))`.
- [ ] `privacy_settings` gains `sightings_enabled INTEGER NOT NULL DEFAULT 0 CHECK (sightings_enabled IN (0,1))` and `sightings_notice_at TEXT`.
- [ ] `privacy_letters` gains `closed_at TEXT` and `imported INTEGER NOT NULL DEFAULT 0 CHECK (imported IN (0,1))` via `ALTER TABLE … ADD COLUMN` (no rebuild).
- [ ] `db.rs`: migration 41 registered; `LATEST_VERSION` assertion and the "latest" `user_version` assertion (`db.rs:2849`) move to 41 — the assertion at `db.rs:~2976` stays 40 if it applies migrations only up to 40 (check what it applies); the three new tables added to `EXPECTED_TABLES`; tests `migration_41_*` prove: a 40-book upgrades keeping letters, replies and settings; every CHECK/UNIQUE above rejects a bad row; deleting a member cascades its sightings and searches; `json_valid` rejects bad JSON in `privacy_imports.report`; new columns default correctly on existing rows.

### Rust `data_brokers.rs` (new module, registered in `lib.rs`)

- [ ] Key commands following `price_quotes_key_status/set_key/clear_key` over the same `SecretStore`: `data_brokers_tavily_key_status() -> { stored: bool }`, `data_brokers_tavily_set_key(key)` (trimmed, 1–200 chars, no whitespace or control characters, else `invalid_key` without storing), `data_brokers_tavily_clear_key()`; keyring entry name distinct from every existing one (e.g. `data-brokers.tavily`); the key is never returned, logged or included in an error message.
- [ ] `data_brokers_tavily_search(query, include_domains, max_results)`: validates before any request — `query` 1–400 chars, `include_domains` 0–20 entries each a lower-case host (same rule as the core `HOST_RE`; empty = no domain filter), `max_results` 1–20 — else `invalid_request`. Sends exactly one `POST https://api.tavily.com/search` with JSON `{query, max_results, search_depth: "basic", include_answer: false, include_raw_content: true}` plus `include_domains` only when non-empty and `Authorization: Bearer <key>`; follows no redirect (a 3xx is `rejected`); 30 s timeout; response body capped at 2 MB (`too_large`) — source `tavily.py` limits.
- [ ] Result: `[{ url, title, content, rawContent }]`, only `http`/`https` URLs ≤ 2 048 chars (others dropped and counted in `dropped`), `title` ≤ 300, `content` ≤ 2 000 and `rawContent` (nullable, read from Tavily's `raw_content` key) ≤ 20 000 chars (cut, with `truncated: true`); returned as `{ results, dropped, truncated }`. Page text is returned to core for matching only; Rust never stores or logs it.
- [ ] Errors: `no_key` (nothing stored, no request made), `invalid_key` (401/403), `quota` (429, 432, 433), `busy` (5xx), `offline` (connect/timeout), `rejected` (other, including malformed JSON or a body with no `results` array), `too_large`, `invalid_request`, `store_failed` (no OS password store or it failed; nothing stored, no request); serialized like `OutlookError` (`{ code, message }`).
- [ ] `data_brokers_read_export(dir)`: canonicalizes `dir` (must be an existing directory); reads only `*.yaml`, `*.yml`, `*.json` at the top level and in the subfolders `settings/`, `requests/`, `sightings/` (no deeper); never follows a symlink; skips files over 2 MB and stops after 50 files; never writes. Returns `{ files: [{ path, text }], skipped: [{ path, reason }] }` with `path` relative and `/`-separated; non-UTF-8 files are skipped with reason `not_text`.
- [ ] Tests with a mocked HTTP layer and `MemoryStore` (pattern from `outlook.rs`): exactly one POST to the Tavily host with the exact body; no request when the key is missing or input invalid; redirect, 401, 429/432, 5xx, oversize and malformed JSON map to their codes; the key never appears in any error string or debug output (assert on the formatted error); export reader on a temp dir: allowed files read, other extensions/deeper folders/symlinks/oversize skipped with reasons, cap at 50.

### TypeScript wrapper `src/data-brokers-ipc.ts` (new)

- [ ] Typed functions `tavilyKeyStatus`, `tavilySetKey`, `tavilyClearKey`, `tavilySearch(query, includeDomains, maxResults)`, `readExport(dir)`, exported types `TavilyHit`, `TavilySearchResult`, `ExportFile`, `ExportRead`, and `DataBrokersIpcError` with the code union above (pattern: `src/outlook.ts` `OutlookError`/`toOutlookError`).
- [ ] `tests/fixtures/data-brokers-ipc.json` lists every command's args and result with invented values (`.test` domains, invented names); `tests/data-brokers-ipc.test.ts` and `src-tauri/src/data_brokers_ipc_tests.rs` both check it (args equal the Rust parameters; every `data_brokers_*` command is registered in `lib.rs`; error codes match).

## Acceptance Criteria

1. Migration 41 upgrades a version-40 book and enforces every constraint above — verification: unit test (`cargo test --manifest-path src-tauri/Cargo.toml migration_41`).
2. Tavily search: one POST to the Tavily host with the exact body, no redirect, caps, error mapping, no request without key or with invalid input — verification: unit test (`cargo test --manifest-path src-tauri/Cargo.toml data_brokers`).
3. The key never leaves the password store: never returned, logged or in an error — verification: unit test (cargo) and command output (`rg -n 'println!|eprintln!|dbg!|log::|tracing::' src-tauri/src/data_brokers.rs` prints nothing).
4. The export reader is read-only and bounded as listed — verification: unit test (cargo, temp dir).
5. Rust and TS agree on the IPC contract — verification: unit test (`cargo test --manifest-path src-tauri/Cargo.toml data_brokers_ipc` and `npx vitest run tests/data-brokers-ipc.test.ts`).
6. Crate and types clean — verification: command output (`cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` exit 0; `cargo test --manifest-path src-tauri/Cargo.toml` exit 0; `npx tsc --noEmit -p .` exit 0).

## Files to Read

- The `reads` list above; `src-tauri/src/db.rs` (migrations list, `EXPECTED_TABLES`, `migration_40_*` tests); `src/outlook.ts` (`call`, error type pattern); `src/core/data-broker-catalog.ts` (`HOST_RE`).
- `.claude/rules/rust-backend.md`, `.claude/rules/tests.md`; skills `tauri-v2`, `rust-best-practices`, `rust-async-patterns`, `tdd`.

## Files to Create / Change

- Exactly the `writes` list: new migration, `db.rs`, new `data_brokers.rs` + `data_brokers_ipc_tests.rs`, `lib.rs` (module + `generate_handler!` entries), new `src/data-brokers-ipc.ts`, new fixture and TS test.

## Constraints

- Must: reuse `SecretStore`/`KeyringStore` and the existing HTTP client setup; GET/POST discipline (only one POST, to the Tavily host).
- Must NOT: edit migrations 0039/0040; log or return the key; follow redirects; read outside the chosen folder; touch core or UI files.
- Non-negotiable 6: fixtures and tests use invented values only; never open the source project's data folder.

## Verification

- Targeted: `cargo test --manifest-path src-tauri/Cargo.toml migration_41`, `cargo test --manifest-path src-tauri/Cargo.toml data_brokers`, `npx vitest run tests/data-brokers-ipc.test.ts`.
