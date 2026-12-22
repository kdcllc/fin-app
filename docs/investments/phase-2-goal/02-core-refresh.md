# Task 02: TS bridge and core price refresh

## Objective

The webview can call task 01's commands through typed wrappers (`src/price-quotes.ts`),
and a new core file `src/core/price-refresh.ts` decides which commodities are due,
asks a `PriceQuotePort` for quotes (primary provider, then the Alpha Vantage fallback),
converts each decimal string exactly to the commodity's scaled integer, upserts the
`prices` cache without ever touching a manual price, records every attempt per computer so
a lasting failure is not retried (or sent to the fallback) until the next period, and
reports freshness ("Stale") for any price. No UI in this task.

## Dependencies

- `01-rust-quotes` (the IPC fixture `tests/fixtures/price-quotes-ipc.json` and command names)

```yaml
# --- task ownership contract ---
writes:
  - src/core/price-refresh.ts               # new: port type, plan, conversion, refresh, freshness
  - src/core/index.ts                       # barrel exports for price-refresh (targeted-insertion)
  - src/price-quotes.ts                     # new: invoke wrappers, PriceQuotesError, livePrices setting, tauriPriceQuotes port
  - tests/core/price-refresh.test.ts        # new
  - tests/price-quotes-ipc.test.ts          # new: TS side of the IPC fixture
reads:
  - docs/investments/phase-2-goal/goal.md   # Frozen IPC contract, decision rows 5-10
  - tests/fixtures/price-quotes-ipc.json    # produced by task 01 (read-only here)
  - src/core/investment-types.ts            # Commodity, Price, QuoteSource, PRICE_SOURCES
  - src/core/repositories/prices.ts         # upsert (ON CONFLICT per commodity/date/source), latest, listByCommodity
  - src/core/repositories/commodities.ts    # list, get
  - src/core/money-math.ts                  # divRoundHalfAway (BigInt)
  - src/core/local-date.ts                  # formatLocalIsoDate, localToday
  - tests/core/local-date.test.ts           # time-zone pinning pattern (process.env.TZ set + restored)
  - src/core/investments.ts                 # holdings() (unchanged consumer of prices.latest)
  - src/outlook.ts                          # invoke wrapper + error class + settings.json key pattern
  - tests/outlook-ipc.test.ts               # fixture-test pattern (vi.mock of invoke and LazyStore)
  - tests/support/test-db.ts                # openTestDb for core tests
  - .claude/rules/typescript-ui.md
  - .claude/rules/tests.md
depends_on: ["01-rust-quotes"]
owner: implementer
rewrite_semantics: whole-file          # new files; src/core/index.ts: targeted-insertion
eval_depth: full   # task 03 (UI) and task 04 (flow test) build on these exports
```

## Requirements (exhaustive — the evaluator verifies every item)

### Bridge `src/price-quotes.ts` (the only TS file that invokes `price_quotes_*`)
- [ ] Typed wrappers `priceQuotesKeyStatus()`, `priceQuotesSetKey(provider, key)`,
      `priceQuotesClearKey(provider)`, `priceQuotesFetch(provider, symbols)`,
      `priceQuotesUsage()` with the exact command names and camelCase args of the contract.
- [ ] `PriceQuotesError extends Error` with `code` (the goal's command codes; an unknown
      code from Rust becomes `failed`) and `retryAfterSecs`; `toPriceQuotesError(e)` maps
      invoke rejections. Nothing in the file logs, stores or returns a key; `setKey` passes
      it straight to invoke.
- [ ] Per-computer setting in `settings.json` under the key `livePrices`
      (`{ enabled: boolean }`, default `{ enabled: false }`; anything malformed reads as
      off): `loadLivePrices()`, `saveLivePrices(value)`, using its own `LazyStore`, as
      `src/outlook.ts` does. Other keys of `settings.json` are untouched.
- [ ] Per-computer **attempt record** in the same `settings.json`, key `livePricesAttempts`:
      `{ "version": 1, "records": QuoteAttempt[] }` (type from the core, below). Read and
      written through the same `LazyStore` instance as `livePrices` (`store.set` then
      `store.save()`), so it survives app restarts like every other `settings.json` key.
      Missing, malformed, wrong-version or partly invalid data reads as `[]` (invalid
      entries dropped), never an error; other `settings.json` keys are untouched.
- [ ] After `priceQuotesSetKey(provider, …)` or `priceQuotesClearKey(provider)` succeeds,
      the bridge removes that provider's records from `livePricesAttempts` (a fixed key
      must not wait for the next close because of an old `unauthorized`).
- [ ] `tauriPriceQuotes: PriceQuotePort` implementing the core port with these wrappers,
      including `loadAttempts`/`saveAttempts` over `livePricesAttempts`.

### Core `src/core/price-refresh.ts` (pure logic + repos; no Tauri import)
- [ ] `PriceQuotePort` interface: `keyStatus()`, `fetch(provider, symbols)` returning the
      contract's `FetchResult` type (declared here as TS types: `QuoteProvider`,
      `FetchedQuote`, `QuoteFailure`, `ProviderUsage`, `KeyStatus`), and a port error
      type with a `code` the core can read (the bridge's error satisfies it structurally).
      The port also has `loadAttempts(): Promise<QuoteAttempt[]>` and
      `saveAttempts(records: QuoteAttempt[]): Promise<void>`, where
      `QuoteAttempt = { provider: QuoteProvider; symbol: string /* upper-case quote symbol */;
      code: string /* the failure or command-error code */; at: string /* ISO instant */ }`.
      The core exports `memoryAttemptLog()` (an in-memory `{ loadAttempts, saveAttempts }`
      pair) for tests and fake ports. Why TS and not Rust: the trading-day schedule
      (`expectedClose`, local day) lives in the core and Rust has no time-zone data; the
      Rust budget ledger stays the hard free-tier guard underneath.
- [ ] `decimalToScaled(text, priceScale): { value: number; rounded: boolean }`: accepts
      only the canonical decimal of the contract; computes `digits × priceScale / 10^k`
      in BigInt and rounds half away from zero (`divRoundHalfAway`); `rounded` is true when
      a remainder was dropped; throws `ValidationError` for a non-canonical string, zero, or
      a result above `Number.MAX_SAFE_INTEGER`. Works for any positive `price_scale`, not
      only powers of ten. No `Number()`/`parseFloat` of the decimal text anywhere.
- [ ] `quoteSettingProblem(kind, source, symbol): string | null` — `tiingo` only for
      stock/etf/mutual_fund; `goldprice` only for metal with `XAU|XAG|XPT|XPD`;
      `alphavantage` for stock/etf/mutual_fund, or metal with `XAU|XAG`; `metalcharts`
      → "not available in this version"; securities symbol `^[A-Za-z0-9][A-Za-z0-9.\-]{0,15}$`;
      `none` always fine. Returns a user-facing sentence or null.
- [ ] `defaultQuoteSource(kind)` → `tiingo` for stock/etf/mutual_fund, `goldprice` for
      metal, `none` otherwise; the quote symbol defaults to the commodity's `symbol`.
- [ ] Schedule, with `now: Date` injected everywhere (never `new Date()` inside logic):
      `expectedClose(now)` → `{ date, instant }`: in `America/New_York` (via
      `Intl.DateTimeFormat`), the latest weekday whose 20:00 ET has passed (20:00 so
      Tiingo has posted stock closes and fund NAVs; holidays are not modelled).
      A **security** is due when none of its `tiingo`/`alphavantage` rows has
      `fetched_at ≥ expectedClose(now).instant` (so at most one fetch per trading day).
      A **metal** is due when none of its `goldprice`/`alphavantage` rows has
      `fetched_at` within the last 15 minutes. Archived commodities, `quote_source`
      `none`/`metalcharts` and missing/invalid quote symbols are skipped with a reason.
- [ ] **Attempt rules** (on top of the row rules above; keyed by provider + upper-case
      quote symbol, so two commodities sharing a symbol share the record):
      - *Lasting* codes: `not_found`, `no_price`, `not_available`, `unauthorized`.
        *Transient* codes: `offline`, `rate_limited`, `budget_exhausted`, `bad_response`,
        `failed`. Stop codes (`book_read_only`, `no_password_store`, `invalid_input`,
        `no_key`) are never recorded.
      - A provider is **settled** for a symbol when its newest record has a lasting code
        and `at ≥` the period start: for securities `expectedClose(now).instant`, for
        metals the start of the user's local day of `now` (local midnight). So a lasting
        failure is not tried again until the next close (securities) or the next local day
        (metals).
      - A provider is **cooling** for a symbol when its newest record has a transient code
        and `at > now − 15 min`: transient failures retry on the normal 15-minute cadence,
        never sooner (a Portfolio and a Securities refresh a minute apart don't both call).
      - A due commodity's provider chain is its primary, then `alphavantage` when the
        fallback rule allows it. The refresh calls the first provider in the chain that is
        usable, not settled and not cooling; when none is left, the commodity is skipped
        with reason `waiting` and the newest record's `code`.
- [ ] `refreshPrices(repos, port, { now }): Promise<RefreshSummary>`:
      0. `port.loadAttempts()` once, inside the single flight.
      1. `port.keyStatus()`; group due commodities by the provider the attempt rules pick.
         Tiingo or Alpha Vantage is usable only when `storeAvailable` is true and its key
         is set; an unusable primary goes straight to the fallback step (no call).
         goldprice is always usable: with no key, or no password store at all, Rust makes
         a keyless call (task 01 **Keys**).
      2. One `port.fetch` per provider per refresh (≤ 50 symbols per call; split larger
         sets), deduplicated by quote symbol (two commodities may share one).
      3. Fallback: a symbol whose primary call failed (per-symbol failure, or a command
         error other than `book_read_only`/`no_password_store`/`invalid_input`/`offline`;
         offline would fail on Alpha Vantage too) is retried once in the same refresh with
         `alphavantage` only when Alpha Vantage is usable for it: `quoteSettingProblem`
         allows it (so goldprice XPT/XPD never fall back), `storeAvailable` is true, the
         Alpha Vantage key is set, and Alpha Vantage is neither settled nor cooling for that
         symbol. Otherwise the symbol goes to `failed` (first refresh) or `waiting` (later).
         Tiingo or Alpha Vantage with no usable key and no usable fallback is skipped
         `no_key`.
      3a. Recording: after each provider call, every symbol of the call gets a record
         `{ provider, symbol, code, at: now.toISOString() }` for its per-symbol failure,
         or for the call's command error (all symbols of that call); a symbol that got a
         quote has that provider's records removed. Stop codes record nothing. At the end
         of the refresh (also when it ends with a failure other than `book_read_only`),
         records older than 8 days are pruned, the newest 1,000 are kept, and
         `port.saveAttempts` is called once.
      4. Each quote → `decimalToScaled` with the commodity's `price_scale`; the row's
         `date` is the quote's `date` for securities and the user's local date of `asOf`
         for metals (`formatLocalIsoDate(new Date(asOf))`; `date` when `asOf` is null);
         `source` = the provider that answered; `fetched_at` = `now.toISOString()`.
      5. All upserts of one refresh run in one `repos.withTransaction`. Only the live
         source's own row (commodity, date, source) is upserted, so a `manual` or
         `transaction` row is never written; `prices.latest` keeps preferring `manual` on
         the same date.
      6. `book_read_only` from any call stops the refresh at once: nothing is written,
         summary `stopped = { code: "book_read_only", … }`; attempts are not saved.
- [ ] `RefreshSummary`: `updated: { commodityId, provider, date, rounded }[]`,
      `skipped: { commodityId, reason: "not_due" | "no_key" | "off" | "unsupported" |
      "no_symbol" | "archived" | "waiting", code?: string }[]` (`code` only with
      `waiting`: the newest recorded code), `failed: { commodityId, provider, code, message }[]`,
      `stopped: { code, message } | null`.
- [ ] Single flight: a second `refreshPrices` for the same `repos` while one runs returns
      the same promise (a module-level `WeakMap<Repositories, Promise>`), so the Portfolio
      page and the Securities page never double-spend budget.
- [ ] `priceFreshness(commodity, price, newestLiveFetchedAt, now)` →
      `"off" | "none" | "fresh" | "stale"`: `off` when `quote_source` is `none`; `none`
      without a price; a **security** is stale when the price's date is before the weekday
      preceding `expectedClose(now).date`; a **metal** is stale when its newest live row
      was fetched more than 60 minutes ago, or (manual/transaction price) its date is
      before the local today. Plus a helper `freshnessFor(repos, commodity, asOf, now)`
      that reads `prices.latest` and `prices.listByCommodity` and returns the state with the
      price, for the UI.
- [ ] Barrel: export every public name above from `src/core/index.ts` without colliding
      with an existing export (the name-collision test stays green).

## Acceptance Criteria

1. `decimalToScaled`: `"123.4567"` at scale 1,000,000 → 123,456,700 not rounded;
   `"0.0000005"` at 1,000,000 → 1 rounded (half away from zero); `"0.00000049"` → 0 is
   refused as zero-after-rounding (ValidationError); `"2.675"` at scale 100 → 268 rounded;
   `"1.5"` at scale 3 → 5 rounded (non-power-of-ten scale); `"1e3"`, `"-1"`, `"01.5"`,
   `"1."` refused — verification: unit test (`npx vitest run tests/core/price-refresh.test.ts`).
2. Schedule: with injected `now` values (a Tuesday 19:59 ET, Tuesday 20:00 ET, Saturday,
   Monday 08:00 ET), `expectedClose` gives the hand-computed date; a security fetched at
   Tuesday 20:05 ET is not due again until Wednesday 20:00 ET; a metal fetched 14 minutes
   ago is not due, 15 minutes ago is due — verification: unit test. Tests that compute a
   local date (metal re-dating, local day, freshness) pin the zone: `process.env.TZ =
   "America/Chicago"` set before the cases and restored after, as in
   `tests/core/local-date.test.ts`, so local midnight differs from UTC and ET.
3. Refresh on a real in-memory book (`openTestDb`) with a fake port: due securities and
   metals are fetched once per provider call; rows get the right source, date, scaled
   price and `fetched_at`; a manual row on the same date is byte-for-byte unchanged and
   `prices.latest` still returns it; a second refresh at the same `now` calls the port
   zero times — verification: unit test.
4. Fallback and stops: a Tiingo `not_found` with an Alpha Vantage key set is retried on
   Alpha Vantage and stored with source `alphavantage`; without that key it is in
   `failed`; `no_key` for Tiingo with an AV key goes straight to AV; `book_read_only`
   writes nothing and sets `stopped`; two concurrent calls hit the port once; with
   `keyStatus` `storeAvailable: false`, goldprice is still called (keyless) and stores its
   row, Tiingo/AV commodities are skipped `no_key` with zero Tiingo/AV calls, and a
   goldprice `not_found`/`not_available` makes no AV call — verification: unit test.
4a. Attempt record (fake port with `memoryAttemptLog()`, real in-memory book, TZ pinned
   as in AC2): (a) Tiingo `not_found` for `ABCD` with an Alpha Vantage key, AV also
   `not_found`, at Tuesday 21:00 ET → one Tiingo and one AV call, two records saved;
   refreshes at 21:15 ET, 23:00 ET and Wednesday 19:59 ET make zero `fetch` calls and skip
   `ABCD` as `waiting` with code `not_found`; Wednesday 20:00 ET calls Tiingo again;
   (b) same without an AV key → zero AV calls in every step; (c) `unauthorized` command
   error for `[ABCD, WXYZ]` → both recorded, no fetch until the next close; (d) `offline`
   at 21:00 ET → no AV call; 21:10 ET zero calls; 21:15 ET calls Tiingo again; the same
   for `rate_limited` and `budget_exhausted`; (e) goldprice `not_available` for `XPT` at
   10:00 local → no AV call (not allowed for XPT); 10:15 and 23:59 local zero calls;
   00:00 the next local day calls goldprice; (f) a record whose code is `not_found` but
   whose `at` is before the period start does not block — verification: unit test
   (`npx vitest run tests/core/price-refresh.test.ts`).
4b. Attempt persistence (mocked `LazyStore` whose backing map outlives the module):
   `saveAttempts` then a fresh module import (`vi.resetModules()`, i.e. an app restart)
   `loadAttempts` returns the same records; malformed or wrong-version data reads `[]`;
   `priceQuotesSetKey("tiingo", …)` and `priceQuotesClearKey("tiingo")` remove only the
   tiingo records; `livePrices` and other keys are unchanged — verification:
   `npx vitest run tests/price-quotes-ipc.test.ts`.
5. Freshness: hand-computed cases for security/metal × live/manual × fresh/stale/none/off
   (TZ pinned as in AC2) — verification: unit test.
6. IPC contract: each wrapper sends the fixture's command name and args and returns the
   fixture result; every fixture error code maps to a `PriceQuotesError` with that code;
   an unknown code maps to `failed`; `loadLivePrices()` with no stored value is off —
   verification: `npx vitest run tests/price-quotes-ipc.test.ts`.
7. No float parsing of price text in the two new source files — verification: command
   output `grep -nE "parseFloat|toFixed|Math\.(round|floor|ceil|pow)" src/core/price-refresh.ts src/price-quotes.ts`
   prints nothing (exit 1). Not runnable before this task (the files don't exist yet); the
   true positive on a scratch file is recorded in
   `docs/investments/phase-2-goal/criteria-evidence.md`, and the evaluator records the
   true negative on the finished files. `Number(...)` is allowed only on a BigInt result,
   which the evaluator checks by reading the conversion function.
8. Full suite, lint and typecheck green — verification: `npm test`, `npm run lint`,
   `npm run typecheck`.

## Files to Read

- see `reads` above.

## Files to Create / Change

- `src/core/price-refresh.ts`, `src/price-quotes.ts`, `tests/core/price-refresh.test.ts`,
  `tests/price-quotes-ipc.test.ts` — new.
- `src/core/index.ts` — exports only.

## Constraints

- Must: BigInt for every price conversion; injected `now`; invented tickers, prices and
  keys (CLAUDE.md rule 6); SQL only through the existing repositories (no new SQL
  needed); `src/core` never imports `@tauri-apps/*` for this feature (the bridge does).
- Must NOT: change `prices.ts`, `commodities.ts`, `investments.ts` or any schema; call the
  network; touch UI files or the fixture (task 01 owns it).

## Verification

- Targeted: `npx vitest run tests/core/price-refresh.test.ts tests/price-quotes-ipc.test.ts`
- Full (rung 3 via `terminal`): `npm test`, `npm run lint`, `npm run typecheck`.
