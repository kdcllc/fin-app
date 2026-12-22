# Task 02: TS bridge and core price refresh

## Objective

The webview can call task 01's commands through typed wrappers (`src/price-quotes.ts`),
and a new core file `src/core/price-refresh.ts` decides which commodities are due,
asks a `PriceQuotePort` for quotes (primary provider, then the Alpha Vantage fallback),
converts each decimal string exactly to the commodity's scaled integer, upserts the
`prices` cache without ever touching a manual price, and reports freshness ("Stale")
for any price. No UI in this task.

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
- [ ] `tauriPriceQuotes: PriceQuotePort` implementing the core port with these wrappers.

### Core `src/core/price-refresh.ts` (pure logic + repos; no Tauri import)
- [ ] `PriceQuotePort` interface: `keyStatus()`, `fetch(provider, symbols)` returning the
      contract's `FetchResult` type (declared here as TS types: `QuoteProvider`,
      `FetchedQuote`, `QuoteFailure`, `ProviderUsage`, `KeyStatus`), and a port error
      type with a `code` the core can read (the bridge's error satisfies it structurally).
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
- [ ] `refreshPrices(repos, port, { now }): Promise<RefreshSummary>`:
      1. `port.keyStatus()`; group due commodities by primary provider (`quote_source`);
         Tiingo or Alpha Vantage with no key → go to the fallback step for those.
      2. One `port.fetch` per provider per refresh (≤ 50 symbols per call; split larger
         sets), deduplicated by quote symbol (two commodities may share one).
      3. Fallback: a symbol whose primary call failed (per-symbol failure, or a command
         error other than `book_read_only`/`no_password_store`/`invalid_input`) is retried
         once with `alphavantage` when allowed by `quoteSettingProblem` and an Alpha
         Vantage key is set.
      4. Each quote → `decimalToScaled` with the commodity's `price_scale`; the row's
         `date` is the quote's `date` for securities and the user's local date of `asOf`
         for metals (`formatLocalIsoDate(new Date(asOf))`; `date` when `asOf` is null);
         `source` = the provider that answered; `fetched_at` = `now.toISOString()`.
      5. All upserts of one refresh run in one `repos.withTransaction`. Only the live
         source's own row (commodity, date, source) is upserted, so a `manual` or
         `transaction` row is never written; `prices.latest` keeps preferring `manual` on
         the same date.
      6. `book_read_only` from any call stops the refresh at once: nothing is written,
         summary `stopped = { code: "book_read_only", … }`.
- [ ] `RefreshSummary`: `updated: { commodityId, provider, date, rounded }[]`,
      `skipped: { commodityId, reason: "not_due" | "no_key" | "off" | "unsupported" |
      "no_symbol" | "archived" }[]`, `failed: { commodityId, provider, code, message }[]`,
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
   ago is not due, 15 minutes ago is due — verification: unit test.
3. Refresh on a real in-memory book (`openTestDb`) with a fake port: due securities and
   metals are fetched once per provider call; rows get the right source, date, scaled
   price and `fetched_at`; a manual row on the same date is byte-for-byte unchanged and
   `prices.latest` still returns it; a second refresh at the same `now` calls the port
   zero times — verification: unit test.
4. Fallback and stops: a Tiingo `not_found` with an Alpha Vantage key set is retried on
   Alpha Vantage and stored with source `alphavantage`; without that key it is in
   `failed`; `no_key` for Tiingo with an AV key goes straight to AV; `book_read_only`
   writes nothing and sets `stopped`; two concurrent calls hit the port once —
   verification: unit test.
5. Freshness: hand-computed cases for security/metal × live/manual × fresh/stale/none/off
   — verification: unit test.
6. IPC contract: each wrapper sends the fixture's command name and args and returns the
   fixture result; every fixture error code maps to a `PriceQuotesError` with that code;
   an unknown code maps to `failed`; `loadLivePrices()` with no stored value is off —
   verification: `npx vitest run tests/price-quotes-ipc.test.ts`.
7. No float parsing of price text in the two new source files — verification: command
   output `grep -nE "parseFloat|toFixed|Math\.(round|floor|ceil|pow)" src/core/price-refresh.ts src/price-quotes.ts`
   prints nothing (true negative recorded on the finished files; true positive on a scratch
   copy with `parseFloat(text)` added). `Number(...)` is allowed only on a BigInt result,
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
