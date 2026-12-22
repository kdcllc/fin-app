# Task 01: Rust price quotes (adapters, budget guard, key store, commands)

## Objective

A new `src-tauri/src/price_quotes.rs` is the only place fin-app talks to a price service.
It fetches Tiingo daily closes, goldprice.dev metal spot and Alpha Vantage quotes behind an
injected fetcher, turns each quote number into an exact decimal string, enforces each
provider's free-tier budget across restarts, keeps API keys in the OS password store, and
exposes the five commands of the goal's **Frozen IPC contract**. An IPC fixture pins the
contract for task 02.

## Dependencies

- none (phase 1 is on the branch)

```yaml
# --- task ownership contract ---
writes:
  - src-tauri/src/price_quotes.rs              # new: adapters, decimal, budget, keys, commands, unit tests
  - src-tauri/src/price_quotes_ipc_tests.rs    # new: Rust side of the IPC fixture
  - src-tauri/src/lib.rs                       # `mod` lines, `.manage(...)` state, 5 commands in generate_handler!
  - src-tauri/Cargo.toml                       # only: name `raw_value` in serde_json's features (no new crates)
  - tests/fixtures/price-quotes-ipc.json       # new: the frozen contract with invented values
reads:
  - docs/investments/phase-2-goal/goal.md      # Frozen IPC contract, provider table, decision rows
  - src-tauri/src/outlook_store.rs             # SecretStore, KeyringStore, StoreError, testing::MemoryStore (read-only use)
  - src-tauri/src/outlook.rs                   # Env/production client pattern, error type + serde shape, spawn_blocking for the store
  - src-tauri/src/outlook_ipc_tests.rs         # fixture-test pattern (include_str!, all-variants match)
  - tests/fixtures/outlook-ipc.json            # fixture layout to copy
  - src-tauri/src/db.rs                        # OpenBookState, book_kind() -> read-only reason
  - src-tauri/src/ocr.rs                       # app_local_data_dir() usage
  - .claude/rules/rust-backend.md
  - .claude/rules/tests.md
depends_on: []
owner: implementer
rewrite_semantics: whole-file          # new files; lib.rs and Cargo.toml: targeted-insertion
eval_depth: full   # contract task: task 02 consumes the command names, shapes and error codes
```

## Requirements (exhaustive — the evaluator verifies every item)

### Fetcher and HTTP
- [ ] A fetcher trait (e.g. `QuoteFetcher: Send + Sync` with
      `fn get(&self, req: HttpGet) -> BoxFuture<'_, Result<HttpReply, NetError>>`, using
      `futures_util`), where `HttpGet` = parsed `url::Url` + header list and `HttpReply` =
      status, body text (capped at 1 MiB; larger is `bad_response`), optional `Retry-After`
      seconds. The production implementation wraps one `reqwest::Client` built with
      `https_only(true)`, `redirect::Policy::none()`, connect timeout 10 s, total 20 s,
      user agent `fin-app/<CARGO_PKG_VERSION>` and nothing else identifying.
- [ ] URLs are built with `url::Url` path segments / query pairs, never string
      concatenation of user text. Hosts are fixed constants: `api.tiingo.com`,
      `api.goldprice.dev`, `www.alphavantage.co`.
- [ ] Symbol validation before any request: securities `^[A-Za-z0-9][A-Za-z0-9.\-]{0,15}$`
      (sent upper-case to Alpha Vantage, lower-case to Tiingo); metals exactly `XAU`, `XAG`,
      `XPT`, `XPD`; 1-50 symbols, duplicates removed; anything else is `invalid_input`
      before any network or budget use.
- [ ] Network failures map to `offline` (connect error, timeout, DNS). A `reqwest::Error`
      is never formatted into a message (its Display can include the URL, and the Alpha
      Vantage URL carries `apikey`); map to codes only (`.without_url()` if anything).

### Adapters (pure parse functions + the request plan, each unit-tested with invented bodies)
- [ ] **Tiingo**: one `GET https://api.tiingo.com/tiingo/daily/<ticker>/prices` per symbol,
      header `Authorization: Token <key>`; key required (`no_key` command error when
      unset; `no_password_store` when the store is unavailable, see **Keys**). 200 + JSON array → take the row with the greatest `date`; `close` → price;
      `date[..10]` → date; `asOf` null. `[]` or null `close` → `no_price`. 400 or 404 →
      `not_found` for that symbol. 401/403 → command error
      `unauthorized` (stop the batch). 429 → `rate_limited` (cooldown, below).
- [ ] **goldprice.dev**: one `GET https://api.goldprice.dev/v1/prices` (no `symbol`) per
      call, whatever the number of metals; header `Authorization: Bearer <key>` only when
      a key is set (no key, or no password store at all, is a keyless call; see **Keys**). From `symbols[]` keep rows with `quote_currency` `USD`,
      `contract_type` `spot`, `unit` `troy_ounce`, whose `symbol` is `XAU` or
      `XAU-USD-SPOT` (same for XAG, XPT, XPD); `price` (a JSON string, or a number token)
      → price; `computed_at` → `asOf`, and its first 10 chars → `date` (when absent:
      `asOf` null and today's UTC date). A requested metal with no matching row →
      `not_available`. 401 → `unauthorized`; 403 `plan_gated` → every symbol
      `not_available`; 429 → `rate_limited`; 400/422/5xx → `bad_response`.
- [ ] **Alpha Vantage**: one request per symbol to `https://www.alphavantage.co/query`
      with `apikey` as a query pair; key required (`no_key` when unset,
      `no_password_store` when the store is unavailable). Securities: `function=GLOBAL_QUOTE`,
      read `Global Quote` → `05. price` (string) and `07. latest trading day`; an empty
      `Global Quote` object → `not_found`. Metals: only `XAU` and `XAG`
      (`function=GOLD_SILVER_SPOT&symbol=XAU|XAG`; `XPT`/`XPD` → `not_available` with no
      request); read `price` at the top level or one object level down, and `timestamp`
      if present (`asOf`; `date` = its first 10 chars when they are a valid date, else
      today's UTC date). Any body with an `Information` or `Note` key → `rate_limited`,
      blocked until the next 00:00 UTC; `Error Message` → `not_found` for that symbol.
- [ ] Number reading never goes through `f64`: deserialize price fields as
      `Box<serde_json::value::RawValue>` (or read a JSON string's content), then a
      `normalize_decimal(raw: &str) -> Result<String, _>` that accepts an optional pair of
      JSON quotes around `^[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$`, applies the exponent by
      moving the decimal point in the digit string, strips leading/trailing zeros and
      returns the canonical form from the goal (`^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$`).
      Zero, negative, `null`, `NaN`, more than 30 significant digits or exponent beyond
      ±30 → `no_price`/`bad_response` (zero and null are `no_price`).
- [ ] Unit tests cover, for each provider: a good body, a missing symbol, the error
      statuses above, a malformed body, and for `normalize_decimal`: `"4012.75"`,
      `123.4500`, `1.5e2` → `"150"`, `2.5E-3` → `"0.0025"`, `0`, `-1`, `"abc"`, `1e400`.

### Budget guard (per computer, persisted)
- [ ] A `UsageLedger` checked **before** every HTTP request and recorded right after the
      request is sent (success or failure). Limits (rolling windows unless stated):
      Tiingo 50 per 60 min, 1,000 per 24 h, and 500 distinct symbols per UTC calendar month
      (a new symbol beyond 500 is refused; a symbol already counted this month is not);
      goldprice.dev keyless 10 per 60 s and 100 per 60 min; keyed 10 per 60 s and 5,000
      per UTC calendar month; Alpha Vantage 25 per 24 h.
- [ ] A 429 (or Alpha Vantage `Information`/`Note`) sets `blockedUntil` for that provider:
      `Retry-After` seconds when given, else 60 min (Alpha Vantage: next 00:00 UTC).
      While blocked, requests are refused without network use.
- [ ] Refusal before the first request of a call → command error `budget_exhausted`
      with `retryAfterSecs` (seconds until the first window frees); part-way → the
      remaining symbols get per-symbol `budget_exhausted` and the call returns what it has.
- [ ] Stored as JSON at `app_local_data_dir()/price-quotes-usage.json`, written
      atomically (temp file + rename) after each request. The path is resolved lazily:
      `PriceQuotesState` is built in `.manage(...)` before any `AppHandle` exists, so it
      holds the ledger unloaded (e.g. `Mutex<Option<UsageLedger>>` or a `OnceLock`) and
      the first command that needs it resolves `app.path().app_local_data_dir()` from the
      command's `AppHandle`, loads the file and caches it; tests pass a temp-dir path
      directly. Timestamps are unix seconds
      (u64); entries older than the longest window are pruned. An unreadable or damaged
      file is replaced, and every provider is treated as blocked for 60 minutes (fail
      closed). The clock is injected (a `now: u64` parameter or a clock trait) so tests
      cross window and month boundaries without sleeping; UTC month/day boundaries come
      from a small civil-from-days function (no new crate).
- [ ] `usage` rows in the contract shape: windows labelled `minute`, `hour`, `day`,
      `month` or `symbols this month`, each with `limit`, `used`, `resetsAt` (RFC 3339 UTC).

### Keys
- [ ] Keys live in the OS password store through `outlook_store::SecretStore` /
      `KeyringStore` (service `fin-app`), entry names `price-quotes.tiingo`,
      `price-quotes.goldprice`, `price-quotes.alphavantage`; store calls run in
      `spawn_blocking`. `outlook_store.rs` itself is not changed.
- [ ] No password store (`StoreError::NoStore` from the key read in `price_quotes_fetch`):
      - **goldprice**: treated as keyless. The request carries no `Authorization` header,
        it is checked and recorded against the **keyless** windows (10/min, 100/hour), and
        the result's `usage.keyed` is `false`. The call succeeds as any keyless call.
      - **Tiingo** and **Alpha Vantage**: command error `no_password_store`, with no
        fetcher call and no budget use. (A working store with no key saved for them is
        `no_key`, as above.)
      - `price_quotes_set_key` / `price_quotes_clear_key` return `no_password_store`;
        `price_quotes_key_status` returns `storeAvailable: false` (all keys false);
        `price_quotes_usage` reports goldprice with `keyed: false`.
- [ ] `price_quotes_set_key` validates: trimmed, 8-128 chars, ASCII graphic only; else
      `invalid_input` (message says the rule, never echoes the value). Saving replaces.
- [ ] No command returns a key; `price_quotes_key_status` returns booleans only, and
      `storeAvailable: false` (all keys false) when the store is unavailable instead of an
      error. A key is read only inside the fetch path and only placed in the provider's
      auth header (Tiingo, goldprice) or `apikey` query pair (Alpha Vantage).
- [ ] No `println!`/`eprintln!`/log of keys, URLs or bodies anywhere in the module.

### Commands and state
- [ ] Five `#[tauri::command]`s named exactly as the contract, registered in
      `generate_handler!` in `lib.rs`; a `PriceQuotesState` (`.manage`) holds the
      production client, the store handle and a `Mutex`-guarded ledger, so two concurrent
      fetches cannot both spend the last unit of budget.
- [ ] `price_quotes_fetch` first checks `db::book_kind(&OpenBookState)`: no open book or a
      read-only reason → command error `book_read_only`, with no network or budget use.
- [ ] Errors: one `QuoteError { code, message, retry_after_secs }` serialized as
      `{ "code", "message", "retryAfterSecs" }`, code enum serialized snake_case, exactly
      the goal's command codes; per-symbol failures use the goal's per-symbol codes.
- [ ] `tests/fixtures/price-quotes-ipc.json` holds, for every command, `args` and
      `result` in the goal's exact shapes (invented tickers like `ABCD`, `WXYZ`, invented
      prices, invented key `fixture-tiingo-key-0001`), plus an `errors` list with one entry
      per command code and a `failures` list with one entry per per-symbol code.
      `price_quotes_ipc_tests.rs` (`#[cfg(test)] mod` in lib.rs) checks: every command in
      the fixture is in `lib.rs`'s handler list and vice versa for `price_quotes_*`; each
      `result` deserializes into the Rust result type and serializes back equal; every
      code variant appears in the fixture (an exhaustive `match`).

## Acceptance Criteria

1. Adapters parse invented bodies for every provider case listed, including errors, and
   `normalize_decimal` gives the exact strings listed — verification: unit test
   (`cargo test --manifest-path src-tauri/Cargo.toml price_quotes`).
2. With a recording fake fetcher: the only hosts requested are the three constants; the
   only data sent is the symbol (path or `symbol` query), the fixed query pairs and the
   auth header / `apikey`; no request carries a cookie or another header beyond
   `user-agent` and auth — verification: unit test.
3. Budget: the 51st Tiingo request in an hour, the 11th goldprice request in a minute,
   the 101st keyless goldprice request in an hour, the 26th Alpha Vantage request in 24 h
   and the 501st distinct Tiingo symbol in a month are refused without calling the fetcher;
   the 1,001st Tiingo request in 24 h (spread over 21+ hours so the hourly window never
   refuses first) and the 5,001st keyed goldprice request in a UTC calendar month (spread
   so the minute window never refuses first) are refused the same way, and the 1st request
   of the next day / month goes through;
   a refused call before the first request is `budget_exhausted` with `retryAfterSecs`;
   counts survive a reload from the JSON file; a damaged file blocks for 60 minutes;
   windows free up when the injected clock moves on; a 429 with `Retry-After: 120` blocks
   for 120 s — verification: unit test.
4. Keys: set → status true → clear → status false on `MemoryStore`; an unavailable store
   gives `storeAvailable: false`; set rejects a 7-char key and one with a space; the key
   string appears in no `QuoteError` message, no `FetchResult` and no `Debug` output of
   the state across every error path (a test feeds each error case with a known key and
   searches the serialized outputs) — verification: unit test.
5. `book_read_only` is returned with no fetcher call when the book state is read-only or
   no book is open — verification: unit test.
5a. No password store (a store that returns `StoreError::NoStore`, e.g. `MemoryStore`
   set unavailable): a goldprice fetch with a recording fake fetcher succeeds, the
   recorded request has no `authorization` header, the ledger counts it in the keyless
   windows and `usage.keyed` is `false`; a Tiingo fetch and an Alpha Vantage fetch each
   return `no_password_store` with zero fetcher calls and unchanged usage — verification:
   unit test (`cargo test --manifest-path src-tauri/Cargo.toml price_quotes`).
6. The IPC fixture round-trips and covers every command and code — verification:
   `cargo test --manifest-path src-tauri/Cargo.toml price_quotes_ipc`.
7. No new crates; `arbitrary_precision` absent — verification: command output
   `git diff main -- src-tauri/Cargo.lock | grep -c '^+\[\[package\]\]'` prints 0, and
   `grep -n arbitrary_precision src-tauri/Cargo.toml` prints nothing (exit 1). Both were
   run before this task with a true negative on the current tree and a true positive on a
   scratch copy: `docs/investments/phase-2-goal/criteria-evidence.md`.
8. Whole Rust suite and lints green — verification:
   `cargo test --manifest-path src-tauri/Cargo.toml` and
   `cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings`;
   `rustfmt --check src-tauri/src/price_quotes.rs src-tauri/src/price_quotes_ipc_tests.rs`.

## Files to Read

- see `reads` above; the goal's provider table gives the defensive assumptions.

## Files to Create / Change

- `src-tauri/src/price_quotes.rs` — new module (may hold its tests in `#[cfg(test)] mod tests`).
- `src-tauri/src/price_quotes_ipc_tests.rs` — new fixture test.
- `src-tauri/src/lib.rs` — `mod price_quotes;`, `#[cfg(test)] mod price_quotes_ipc_tests;`,
  `.manage(price_quotes::PriceQuotesState::...)`, five handler entries.
- `src-tauri/Cargo.toml` — `serde_json = { version = "1", features = ["raw_value"] }` only.
- `tests/fixtures/price-quotes-ipc.json` — new.

## Constraints

- Must: integer/string decimal math only; invented values only (CLAUDE.md rule 6);
  reuse `outlook_store` unchanged; follow the outlook error/serde pattern.
- Must NOT: call a real service in any test (no test builds the production client and
  sends); add crates; touch `src-tauri/capabilities/`, `tauri.conf.json`, `outlook_store.rs`
  or any TS file; write the book (this task never touches SQL).

## Verification

- Targeted: `cargo test --manifest-path src-tauri/Cargo.toml price_quotes`
- Full (rung 3 via `terminal`): `cargo test --manifest-path src-tauri/Cargo.toml` and clippy.
