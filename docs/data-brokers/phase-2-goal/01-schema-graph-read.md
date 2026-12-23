# Task 01: Schema 0040 and read-only Graph mailbox access

## Objective

The book has a `privacy_replies` table, `privacy_letters` accepts a `reminder` follow-up
kind, and `privacy_settings` remembers when replies were last checked. The Rust side can
sign the Data brokers connection in with `Mail.Read` (Business connections unchanged)
and list inbox messages read-only through a new `outlook_list_messages` command, with a
typed TypeScript wrapper in `src/outlook.ts`. This is the contract every later task uses.

## Dependencies

- none

```yaml
# --- task ownership contract ---
writes:
  - src-tauri/migrations/0040_data_broker_replies.sql
  - src-tauri/src/db.rs
  - src-tauri/src/outlook.rs
  - src-tauri/src/outlook_auth.rs
  - src-tauri/src/outlook_ipc_tests.rs
  - src-tauri/src/lib.rs
  - src/outlook.ts
  - src/components/EmailReviewDialog.tsx
  - tests/fixtures/outlook-ipc.json
  - tests/outlook-ipc.test.ts
  - tests/outlook-shared.test.ts
reads:
  - src-tauri/migrations/0039_data_brokers.sql
  - src/core/repositories/privacy-letters.ts
  - docs/data-brokers/README.md
depends_on: []
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: full   # contract task: schema + IPC shape consumed by tasks 02-04
```

## Requirements (exhaustive — the evaluator verifies every item)

### Migration `0040_data_broker_replies.sql` (new file; 0039 untouched)

- [ ] `privacy_letters` is rebuilt (SQLite cannot alter a CHECK) so `kind IN ('direct', 'reminder')`; every existing row, column, default, the `UNIQUE (member_id, broker_id, kind)` and the `member_id` foreign key survive; the rebuild runs with foreign keys respected the way earlier rebuild migrations in this repo do it (follow an existing rebuild migration's pattern).
- [ ] New table `privacy_replies`: `id INTEGER PRIMARY KEY`; `message_key TEXT NOT NULL UNIQUE` (the mail's internet message id, else Graph id); `letter_id INTEGER REFERENCES privacy_letters (id) ON DELETE SET NULL` (null = not matched); `broker_id TEXT` (null = unknown sender); `received_at TEXT NOT NULL`; `sender TEXT NOT NULL`; `subject TEXT NOT NULL`; `category TEXT NOT NULL CHECK (category IN ('done','needs_info','confirm_link','refused','no_record','acknowledged','auto_reply','needs_review'))`; `decided_by TEXT NOT NULL CHECK (decided_by IN ('rules','model','none'))`; `authenticated INTEGER NOT NULL CHECK (authenticated IN (0,1))`; `link_url TEXT` (only an allowed confirmation link); `excerpt TEXT NOT NULL` (visible text, at most 2000 characters, enforced by `CHECK (length(excerpt) <= 2000)`); `handled_at TEXT` (owner marked it handled); `checked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))`.
- [ ] Index on `privacy_replies (letter_id)`.
- [ ] `privacy_settings` gains `replies_checked_at TEXT` (nullable) via `ALTER TABLE ... ADD COLUMN`.
- [ ] `db.rs`: migration 40 registered, `LATEST_VERSION` assertion moved to 40, the `user_version(...) == 39` assertion at `db.rs:2844` (latest) updated to 40 — the one at `db.rs:2883` applies only migrations 38..39 and stays 39 — `privacy_replies` added to `EXPECTED_TABLES`, and tests named `migration_40_*` prove: a 39-book with a `direct` letter upgrades keeping that row; `reminder` is accepted and `other` rejected; a second `reminder` for the same member/broker is rejected; the `privacy_replies` CHECKs reject a bad category, a bad `decided_by` and a 2001-character excerpt; deleting a letter sets `letter_id` to null; a duplicate `message_key` is rejected. The existing migration-39 test that asserts `letter("reminder")` is rejected (`db.rs:~2941`) is updated to run against the version-39 schema only (or moved into the 40 test as the accepted case), so the suite stays green.

### Rust: read scope only for the module connection

- [ ] `outlook_auth.rs` keeps `SCOPES` byte-identical and adds `READ_SCOPES` = `SCOPES` plus `https://graph.microsoft.com/Mail.Read`; `authorize_url` takes the scope string to use; the existing test still asserts `SCOPES` for the default, and a new test asserts `READ_SCOPES` when reading is asked.
- [ ] `outlook_connect` takes an optional `read_mail: Option<bool>` (`readMail` over IPC); absent or false ⇒ exactly today's behaviour and scopes; true ⇒ `READ_SCOPES` for the authorize URL and the code exchange.
- [ ] Token refresh for reading uses `READ_SCOPES`; an access token obtained with `SCOPES` is never used for a read call (cache keyed by scope set, or no reuse) — a test proves the list call requests a `READ_SCOPES` token.
- [ ] New command `outlook_list_messages(client_id, connection_id, since: Option<String>, max: u32)` registered in `lib.rs`: GET `/me/mailFolders/inbox/messages` with `$select=id,internetMessageId,subject,from,receivedDateTime,body,internetMessageHeaders`, `$orderby=receivedDateTime asc` (oldest first, so a capped run never skips older mail), `$filter=receivedDateTime ge <since>` when given (validated ISO-8601 UTC, else rejected without a request), `$top` ≤ 50, following `@odata.nextLink` only on the Graph host, stopping at `max` (clamped to 1..=200); the result is `{ messages, more }` where `more` is true when it stopped at `max` with mail left.
- [ ] Only GET requests are issued to the mailbox (no PATCH/POST/DELETE, nothing marked read, moved or deleted) — a test asserts every request method the list path makes is GET.
- [ ] Each message is returned as `{ id, internetMessageId, subject, fromAddress, fromName, receivedAt, bodyType: "text"|"html", body, headers: [{name, value}] }`; body capped at 100 000 characters and each header value at 4 000, cut silently is NOT allowed — a cut sets `truncated: true` on that message.
- [ ] Errors map to the existing `OutlookError` codes; a 403 from the list call maps to a new code `needs_read_permission` (phase 1 sign-ins lack Mail.Read); 401 retried once like send; 429/503 busy as send does; no token, body or header is logged.
- [ ] A read-scoped token refresh that fails for consent (`consent_required`, `interaction_required`, `invalid_scope`, `invalid_grant` with AADSTS65001, or any AADSTS65001) maps to `needs_read_permission` on the read path only (the send path keeps today's mapping, `outlook_auth.rs:298-310`); a test per error form.
- [ ] `needs_read_permission` is added to Rust `ErrorCode` (with its user message), to `all_codes()` in `outlook_ipc_tests.rs`, to the fixture's error list, to the TS `OutlookErrorCode`/`CODES`, and to `outlookErrorText` in `src/components/EmailReviewDialog.tsx` (sentence: "Sign in again so fin-app can read broker replies."); no other line of that file changes.
- [ ] Tests pin `SCOPES` (not `READ_SCOPES`) on the default code exchange (`outlook.rs:~421`) and on the send refresh (`outlook.rs:~558`).

### TypeScript wrapper (`src/outlook.ts`)

- [ ] `connectOutlookAccount` accepts an optional `readMail?: boolean` and passes `readMail: true` to `outlook_connect` only when set; when absent the invoke arguments are exactly `{ clientId, connectionId }` as today (existing Business tests unchanged).
- [ ] New exported type `OutlookInboxMessage` (the shape above) and function `outlookListMessages(clientId, connectionId, opts: { since?: string; max: number }): Promise<{ messages: OutlookInboxMessage[]; more: boolean }>`, using the same book-token sync as `outlookSend` (`src/outlook.ts:122-143`: fill the local store from the book copy, retry once with the book token on `sign_in_expired`, publish a rotated token back).
- [ ] `needs_read_permission` is a known `OutlookError` code in the TS error type.
- [ ] `tests/fixtures/outlook-ipc.json` gains an `outlook_list_messages` entry with invented `.test` data; `tests/outlook-ipc.test.ts` and `src-tauri/src/outlook_ipc_tests.rs` both check it, so Rust and TS agree on argument and result names; the Rust command count assertion (`outlook_ipc_tests.rs:173`) becomes 8.
- [ ] Optional IPC arguments: the `outlook_connect` fixture keeps `args` = `{ clientId, connectionId }` (the Business call, unchanged) and gains `"optionalArgs": ["readMail"]`; the Rust fixture test accepts a Rust parameter that is listed in `optionalArgs` and absent from `args`, and still fails for any other unlisted parameter; `tests/outlook-ipc.test.ts` adds a case where `readMail: true` is sent alongside the fixture args.

## Acceptance Criteria

1. Migration 40 upgrades a version-39 book, keeps letter rows, enforces every CHECK/UNIQUE/FK above — verification: unit test (`cargo test --manifest-path src-tauri/Cargo.toml migration_40`).
2. `SCOPES` is unchanged and Business connect sends exactly `{ clientId, connectionId }` — verification: command output (`git diff main -- src-tauri/src/outlook_auth.rs | grep -E '^-pub const SCOPES|^-    "https://graph.microsoft.com/Mail.Send'` prints nothing) and unit test (`npx vitest run tests/outlook-ipc.test.ts tests/outlook-connection.test.tsx tests/outlook-settings.test.ts`).
3. `readMail: true` requests `READ_SCOPES` for authorize, exchange and refresh; default connect, exchange and send refresh request `SCOPES`; read-path consent failures map to `needs_read_permission` — verification: unit test (cargo).
4. The list command issues only GET requests, follows nextLink only on the Graph host, clamps `max`, rejects a bad `since`, flags truncation, maps 403 to `needs_read_permission` — verification: unit test (cargo, mock HTTP like the existing send tests).
5. Rust and TS agree on the `outlook_list_messages` IPC shape — verification: unit test (`cargo test --manifest-path src-tauri/Cargo.toml outlook_ipc` and `npx vitest run tests/outlook-ipc.test.ts`).
6. Whole Rust crate stays clean — verification: command output (`cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` exit 0; `cargo test --manifest-path src-tauri/Cargo.toml` exit 0).

## Files to Read

- `src-tauri/migrations/0039_data_brokers.sql` — current privacy tables.
- An existing table-rebuild migration in `src-tauri/migrations/` (search `ALTER TABLE .* RENAME` / `_new`) — rebuild pattern.
- `src-tauri/src/db.rs` — migration list, `EXPECTED_TABLES`, `migration_39_*` tests (pattern).
- `src-tauri/src/outlook.rs`, `src-tauri/src/outlook_auth.rs`, `src-tauri/src/outlook_ipc_tests.rs` — connect, token refresh (lines ~410-430, ~550-560), send, error mapping, mock-HTTP tests.
- `src/outlook.ts` — `call`, `connectOutlookAccount`, error type.
- `tests/outlook-ipc.test.ts`, `tests/fixtures/outlook-ipc.json`.
- `.claude/rules/rust-backend.md`, `.claude/rules/tests.md`; skills `tauri-v2`, `rust-best-practices`, `rust-async-patterns`, `tdd`.

## Files to Create / Change

- `src-tauri/migrations/0040_data_broker_replies.sql` — new migration.
- `src-tauri/src/db.rs` — register 40, expected tables, tests.
- `src-tauri/src/outlook_auth.rs` — `READ_SCOPES`, scope-parameterised authorize URL, tests.
- `src-tauri/src/outlook.rs` — `read_mail` on connect, read-scoped token, `outlook_list_messages`, tests.
- `src-tauri/src/outlook_ipc_tests.rs` — fixture check for the new command.
- `src-tauri/src/lib.rs` — register the command.
- `src/outlook.ts` — `readMail`, `OutlookInboxMessage`, `outlookListMessages`, error code.
- `src/components/EmailReviewDialog.tsx` — one `case "needs_read_permission"` in `outlookErrorText`.
- `tests/fixtures/outlook-ipc.json`, `tests/outlook-ipc.test.ts` — IPC contract.
- `tests/outlook-shared.test.ts` — only if a pinned list of error codes or exports there must grow.

## Constraints

- Must: keep Business behaviour byte-identical; follow the existing send path's HTTP/mock patterns; GET only on the mailbox.
- Must NOT: edit migration 0039; log tokens, bodies or headers; add Mail.Read to `SCOPES`; touch module or core TS files (tasks 02/03).
- Non-negotiable 6: fixture mail uses invented names and `.test` domains only.

## Verification

- Targeted: `cargo test --manifest-path src-tauri/Cargo.toml migration_40`, `cargo test --manifest-path src-tauri/Cargo.toml outlook` and `npx vitest run tests/outlook-ipc.test.ts tests/outlook-connection.test.tsx tests/outlook-settings.test.ts tests/outlook-shared.test.ts`.
