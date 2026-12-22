# Goal: investments-live-prices (phase 2 of the investment module)

## Problem Statement

Phase 1 values holdings only at prices the user types in, so the Portfolio page goes out
of date the day after each entry. Phase 2 lets a computer that has the book open for
editing fetch end-of-day closes for stocks, ETFs and mutual funds (Tiingo) and delayed
spot prices for gold, silver, platinum and palladium (goldprice.dev), with Alpha Vantage
as the fallback, using the user's own free keys kept in the operating system's password
store. It is off until the user turns it on, never exceeds a free tier, keeps manual
prices on top, and shows the last known price with a "Stale" badge when it cannot refresh.

Research brief: `_memory/research/investment-module.md` (section "Price services").
Phase 1: `docs/investments/phase-1-goal/` (schema 34, `prices` table, `commodities.quote_source`).

## Discovery Summary (Phase 1 Q&A)

Decisions made by the user on 2026-12-21 (plan confirmed; "remove token constraint and
complete this feature development, make version 0.32.0"). The evaluator checks every row.

| # | Question | Answer |
|---|----------|--------|
| 1 | Providers | Tiingo for stock/etf/mutual_fund (daily close); goldprice.dev for gold/silver/platinum/palladium spot (15-min delayed, keyless allowed, key optional); Alpha Vantage fallback (GLOBAL_QUOTE for securities, GOLD_SILVER_SPOT for gold and silver). MetalCharts and Finnhub not in this phase. |
| 2 | Where HTTP runs | Rust only (`src-tauri/src/price_quotes.rs`), never the webview; the CSP stays `connect-src ipc:` only. Only the ticker or metal symbol (and the key, as auth) leaves the machine. |
| 3 | Keys | OS keychain via `keyring`, per computer. The webview can set, clear and ask "is a key set", never read a key back. |
| 4 | Opt-in | Off until the user turns it on (per computer). |
| 5 | Cache | The `prices` table is the cache: upsert per commodity/date/source. A manual price for a date always wins and is never overwritten. |
| 6 | Refresh cadence | Securities at most once per trading day, after the close; metals at most every 15 minutes. |
| 7 | Budget guard | Per provider: Tiingo 50/hour and 1,000/day (and 500 distinct symbols/month, from the research brief); goldprice.dev keyless 10/min and 100/hour, keyed 10/min and 5,000/month; Alpha Vantage 25/day. The app never exceeds a free tier. |
| 8 | Offline / failing | Keep the last known price; show a "Stale" badge. |
| 9 | Who fetches | Only a computer with the book open for editing (a read-only or shared read-only copy never fetches). |
| 10 | Number handling | No floats for prices anywhere: quote numbers are read from the raw JSON text as decimal strings and converted exactly to the commodity's scaled integer (`price_scale`). Digits beyond the scale are **rounded half away from zero**, and the refresh summary marks that price as rounded (decided by the planner: refusing would leave no price; the row says so). |
| 11 | Tests | Rust adapters take an injected fetcher; TS tests mock the Tauri invoke or a port. No test or CI step calls a real service; real keys are not available. |
| 12 | Version / docs | Stays 0.32.0 (already bumped on PR 76); the `## [0.32.0]` CHANGELOG section and the Investments help topic get phase 2 lines in task 04. Pull request: draft PR 76. Use the `/feature` workflow. |

## Recalled memory

none (recall not run by the planner; `_kit/memory.sh` was not emitted in this clone)

## Provider documentation (read 2026-12-21/22)

| Provider | Doc URL | What was confirmed | Gaps, specified defensively |
|---|---|---|---|
| Tiingo | https://www.tiingo.com/documentation/end-of-day ; https://www.tiingo.com/documentation/general/connecting | Latest close: `GET https://api.tiingo.com/tiingo/daily/<ticker>/prices`. Auth: `Authorization: Token <key>` header (or `?token=`; we use the header so the key is never in a URL). Row fields: `date`, `open`, `high`, `low`, `close`, `volume`, `adjClose`, …, `divCash`, `splitFactor`. | Example body and error body not on the page. Assume a JSON array of rows (`date` like `2026-12-18T00:00:00.000Z`, numbers as JSON numbers), `[]` when no data, and a JSON object (usually `{"detail": "..."}`) with 4xx for an unknown ticker or bad token. Use `close` (unadjusted), not `adjClose`, because holdings record real share counts. |
| goldprice.dev | https://goldprice.dev/docs ; https://goldprice.dev/docs/api-reference | Base `https://api.goldprice.dev/v1`. `GET /v1/prices` with no `symbol` returns every symbol the tier allows in one envelope `{"symbols":[{"symbol":"XAU","quote_currency":"USD","unit":"troy_ounce","contract_type":"spot","price":"4012.75","is_stale":false,"computed_at":"2026-10-23T07:00:18.221118+00:00"}],"delayed_minutes":15}`; `price` is a **string**. Spot symbols `XAU-USD-SPOT`, `XAG-USD-SPOT`, `XPT-USD-SPOT`, `XPD-USD-SPOT`. Auth `Authorization: Bearer <key>` (alias `X-API-Key`), keyless allowed. Errors: 400 `invalid_symbol`, 401 `invalid_api_key`, 403 `plan_gated`, 422 `validation_error`, 429 `rate_limited`/`rate_limit_exceeded`/`quota_exceeded`, plain-text 500. Quota headers `X-Quota-*` near 80% of quota. | Error body shape not shown: never parse it beyond an optional `code`/`message` string; map by HTTP status. Keyless tier may omit some metals: a requested metal missing from the envelope is a per-symbol `not_available` failure. `symbol` in a row may be `XAU` or `XAU-USD-SPOT`: match either. Use only rows with `quote_currency` `USD`, `contract_type` `spot`, `unit` `troy_ounce`. |
| Alpha Vantage | https://www.alphavantage.co/documentation/ | `GET https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=<sym>&apikey=<key>`; updated end of each trading day on free keys. A live call with the demo key returned a JSON object with only an `Information` key (the limit/notice channel). | The GOLD_SILVER_SPOT section could not be read (page cut off). A secondary reference gives `function=GOLD_SILVER_SPOT&symbol=GOLD|XAU|SILVER|XAG` and fields `price`, `unit`, `timestamp`. GLOBAL_QUOTE body assumed `{"Global Quote":{"01. symbol":"…","05. price":"…","07. latest trading day":"YYYY-MM-DD",…}}` with string values; `{"Global Quote":{}}` means unknown symbol. Any body with `Information` or `Note` is `rate_limited`; `Error Message` is `not_found` (per symbol). For GOLD_SILVER_SPOT look for `price` at the top level or one object level down, as a string or number token; `timestamp` is optional. |

## Frozen IPC contract (task 01 produces it, task 02 consumes it)

Tauri commands (arguments camelCase, results camelCase, like `outlook_*`). Provider ids:
`"tiingo" | "goldprice" | "alphavantage"`. Task 01 writes these exact shapes into
`tests/fixtures/price-quotes-ipc.json` (invented values only), and both
`src-tauri/src/price_quotes_ipc_tests.rs` and `tests/price-quotes-ipc.test.ts` read it.

| Command | Args | Result |
|---|---|---|
| `price_quotes_key_status` | none | `{ "storeAvailable": true, "keys": { "tiingo": true, "goldprice": false, "alphavantage": false } }` |
| `price_quotes_set_key` | `{ "provider": "tiingo", "key": "<8-128 visible ASCII, no spaces>" }` | `null` |
| `price_quotes_clear_key` | `{ "provider": "tiingo" }` | `null` |
| `price_quotes_fetch` | `{ "provider": "tiingo", "symbols": ["ABCD", "WXYZ"] }` (1-50 symbols) | `FetchResult` below |
| `price_quotes_usage` | none | `{ "providers": [UsageRow, …] }` (all three providers, fixed order tiingo, goldprice, alphavantage) |

```json
{
  "provider": "tiingo",
  "quotes": [
    { "symbol": "ABCD", "price": "123.4567", "date": "2026-12-18", "asOf": null }
  ],
  "failures": [
    { "symbol": "WXYZ", "code": "not_found", "message": "Tiingo has no prices for WXYZ." }
  ],
  "usage": {
    "provider": "tiingo", "keyed": true,
    "windows": [
      { "label": "hour", "limit": 50, "used": 2, "resetsAt": "2026-12-19T02:00:00Z" },
      { "label": "day", "limit": 1000, "used": 2, "resetsAt": "2026-12-20T01:00:00Z" },
      { "label": "symbols this month", "limit": 500, "used": 2, "resetsAt": "2027-01-01T00:00:00Z" }
    ],
    "blockedUntil": null
  }
}
```

- `price` is a canonical decimal string `^(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$`, greater than
  zero, in US dollars per share (securities) or per troy ounce (metals).
- `date` is `YYYY-MM-DD`: the trading day for Tiingo and GLOBAL_QUOTE; for metals it is
  the UTC date of `asOf` (task 02 re-dates metals to the user's local date of `asOf`).
- `asOf` is the provider's ISO timestamp (metals) or `null`.
- Metal symbols in `symbols` are always `XAU`, `XAG`, `XPT` or `XPD`.
- With no password store on the computer, `price_quotes_fetch` for `goldprice` is a
  keyless call (keyless budget, `usage.keyed` false); for `tiingo` and `alphavantage` it
  is the command error `no_password_store` with no request and no budget use.
- Per-symbol failure codes: `not_found`, `no_price`, `not_available`, `bad_response`,
  `budget_exhausted` (the budget ran out part-way; remaining symbols get it).
- Command errors (the whole call fails) serialize as
  `{ "code": "...", "message": "...", "retryAfterSecs": number | null }` with codes:
  `invalid_input`, `no_key`, `no_password_store`, `book_read_only`, `budget_exhausted`,
  `rate_limited`, `unauthorized`, `offline`, `bad_response`, `failed`. Messages are plain
  English, never contain a key, a URL with a query, or response text.

## Success Criteria

- [ ] With live prices off (the default), no `price_quotes_fetch` call is ever made and
      every phase 1 screen and test behaves as before.
- [ ] After the user turns live prices on and marks a security `tiingo` (or a metal
      `goldprice`), opening the Portfolio stores a `prices` row with that source and a
      `fetched_at`, and the holding's market value uses it, exactly (BigInt, no floats).
- [ ] A manual price for the same date still wins and is never changed by a refresh.
- [ ] A second refresh on the same trading day (securities) or within 15 minutes
      (metals) makes no network request.
- [ ] A symbol that failed with a lasting code (`not_found`, `no_price`, `not_available`,
      `unauthorized`) is not asked again, on its provider or the Alpha Vantage fallback,
      until the next close (securities) or the next local day (metals); the per-computer
      attempt record (`settings.json` key `livePricesAttempts`) survives restarts.
      Transient failures retry no sooner than 15 minutes later.
- [ ] The Rust budget guard refuses a request that would pass any free-tier limit in
      decision row 7, across app restarts (persisted per computer).
- [ ] A key can be saved, reported as set, and cleared; no command returns it, and no
      error text, log line or test output contains it.
- [ ] A read-only or shared read-only book never fetches (`book_read_only`), and nothing
      is written.
- [ ] When a refresh fails or the computer is offline, the last price stays and shows "Stale".
- [ ] `npm test`, `npm run lint`, `npm run typecheck`, `cargo test` and
      `cargo clippy -- -D warnings` (manifest `src-tauri/Cargo.toml`) are green; no test
      touches the network.

## Constraints

- CLAUDE.md non-negotiables: integer cents and scaled integers (BigInt in TS, i128/u128
  or string math in Rust), never floats for money or prices; SQL only in `src/core`; tests
  use fixtures and temp dirs; invented test values only (rule 6), including invented
  tickers such as `ABCD`, invented prices and invented keys like `fixture-tiingo-key-0001`.
- The user removed the token cap for this goal (2026-12-21 23:52Z); the 5-task limit and
  one evaluation per task still apply.
- No new npm packages and no new crates. `serde_json`'s `raw_value` feature (already on
  through Tauri) may be named explicitly in `Cargo.toml`; `arbitrary_precision` must not
  be enabled (it changes number handling for every crate).
- The webview CSP (`src-tauri/tauri.conf.json` `connect-src`) and `src-tauri/capabilities/`
  are unchanged.
- Phase 1 behaviour, schema 34 and every existing test stay as they are; no migration.

```yaml
phases:
  align_docs: true
  pull_request: true
  ladder: escalate
  parallel: true
  qa: skip
  trace: blind
```

`qa: skip` because the user-facing changes are checked by component tests and the one
browser check per screen in task 03's evaluation; the QA walk-through runs only when the
user asks. `trace: blind` because the goal adds a secrets surface (API keys in the
password store).

## Out of Scope

- MetalCharts, Finnhub, intraday stock quotes, historical back-fill of prices, non-USD
  quotes, crypto. Metal product details (coin weight, purity, premium over spot) are
  phase 4: in this phase a metal commodity is priced per troy ounce of spot.
- Retirement views, imports, net worth/allocation/performance reports (phases 3, 5, 6).
- Market holiday calendars: a holiday counts as a trading day; the fetch then stores the
  previous close again, which is harmless.
- Syncing keys or the on/off switch between computers.

## Searches

Run by the planner on 2026-12-22 with ripgrep; Phase 3 re-runs them through `terminal`.

- **S1** `rg -n -H 'quote_source|quote_symbol' src --glob '!_memory/**'` — 13 hits
  ```text
  src/core/investment-types.ts:52:  quote_source: QuoteSource;
  src/core/investment-types.ts:53:  quote_symbol: string | null;
  src/core/investment-types.ts:69:  quote_source?: QuoteSource;
  src/core/investment-types.ts:70:  quote_symbol?: string | null;
  src/core/repositories/commodities.ts:32:  quote_source, quote_symbol, collectible, archived, created_at`;
  src/core/repositories/commodities.ts:56:  if (patch.quote_source !== undefined && !QUOTE_SOURCES.includes(patch.quote_source)) {
  src/core/repositories/commodities.ts:57:    throw new ValidationError(`Unknown quote source: ${String(patch.quote_source)}`);
  src/core/repositories/commodities.ts:93:        ["quote_source", input.quote_source],
  src/core/repositories/commodities.ts:95:          "quote_symbol",
  src/core/repositories/commodities.ts:96:          input.quote_symbol === undefined ? undefined : trimOrNull(input.quote_symbol),
  src/core/repositories/commodities.ts:142:        ["quote_source", patch.quote_source],
  src/core/repositories/commodities.ts:144:          "quote_symbol",
  src/core/repositories/commodities.ts:145:          patch.quote_symbol === undefined ? undefined : trimOrNull(patch.quote_symbol),
  ```
- **S2** `rg -n -H 'prices\.(upsert|latest)\(' src --glob '!_memory/**'` — 2 hits
  ```text
  src/modules/investments/SecuritiesPage.tsx:139:      await repos.prices.upsert({
  src/core/investments.ts:2027:    const price = await repos.prices.latest(ctx.commodity.id, opts.asOf);
  ```
- **S3** `rg -n -H 'connect-src' src-tauri/tauri.conf.json --glob '!_memory/**'` — 2 hits
  ```text
  src-tauri/tauri.conf.json:36:        "connect-src": "ipc: http://ipc.localhost",
  src-tauri/tauri.conf.json:48:        "connect-src": "ipc: http://ipc.localhost ws://localhost:1420 http://localhost:1420",
  ```
- **S4** `rg -n -H 'generate_handler!' src-tauri/src --glob '!_memory/**'` — 1 hit
  ```text
  src-tauri/src/lib.rs:227:        .invoke_handler(tauri::generate_handler![
  ```
- **S5** `rg -n -H 'LazyStore\("settings.json"\)' src --glob '!_memory/**'` — 3 hits
  ```text
  src/ai-settings.ts:23:const store = new LazyStore("settings.json");
  src/outlook.ts:259:const store = new LazyStore("settings.json");
  src/settings.ts:69:const store = new LazyStore("settings.json");
  ```
- **S6** `rg -n -H 'outlook_store::' src-tauri/src --glob '!_memory/**'` — 3 hits
  ```text
  src-tauri/src/outlook/secrecy_tests.rs:7:use crate::outlook_store::testing::MemoryStore;
  src-tauri/src/outlook.rs:25:use crate::outlook_store::{self as vault, KeyringStore, SecretStore, StoreError};
  src-tauri/src/outlook.rs:697:    use crate::outlook_store::testing::MemoryStore;
  ```

## Consumers

| Surface | Consumer | Class | Evidence |
|---------|----------|-------|----------|
| `commodities.quote_source/quote_symbol` (UI now sets them) | `src/core/investment-types.ts` | unaffected | test: `tests/core/investment-repositories.test.ts` |
| `commodities.quote_source/quote_symbol` | `src/core/repositories/commodities.ts` | unaffected | test: `tests/core/investment-repositories.test.ts` |
| `prices` rows with live sources | `src/modules/investments/SecuritiesPage.tsx` | changes | task 03 |
| `prices` rows with live sources | `src/core/investments.ts` | unaffected | test: `tests/core/investments-flow.test.ts` |
| webview CSP (must stay IPC-only) | `src-tauri/tauri.conf.json` | unaffected | test: `tests/csp-config.test.ts` |
| Tauri command list | `src-tauri/src/lib.rs` | changes | task 01 |
| `settings.json` gains key `livePrices` | `src/ai-settings.ts` | unaffected | test: `tests/ai-settings-models.test.ts` |
| `settings.json` gains key `livePrices` | `src/outlook.ts` | unaffected | test: `tests/outlook-settings.test.ts` |
| `settings.json` gains key `livePrices` | `src/settings.ts` | unaffected | test: `tests/settings-default-year.test.ts` |
| password store helpers reused read-only | `src-tauri/src/outlook/secrecy_tests.rs` | unaffected | diff: `git diff --exit-code main -- src-tauri/src/outlook_store.rs` |
| password store helpers reused read-only | `src-tauri/src/outlook.rs` | unaffected | diff: `git diff --exit-code main -- src-tauri/src/outlook_store.rs` |

## Tasks (dependency order)

| # | Task file | Layer | Depends on | eval_depth |
|---|-----------|-------|------------|------------|
| 01 | `01-rust-quotes.md` | Rust commands (adapters, budget, keys, IPC fixture) | — | full |
| 02 | `02-core-refresh.md` | TS bridge + core (refresh plan, exact conversion, staleness) | 01 | full |
| 03 | `03-ui-live-prices.md` | React UI (settings, securities, portfolio, card) | 02 | light |
| 04 | `04-flow-help-changelog.md` | flow test, help topic, CHANGELOG 0.32.0 | 01, 02, 03 | light |

The layer order puts Rust before the TS core here because the TS bridge consumes the
command contract that task 01 freezes in its IPC fixture.

Estimated cost: 4 implementer runs + 4 evaluator runs, plus up to one `[structural]`
re-evaluation; about 1.6-2.0M agent tokens. Merge stays the user's call.
