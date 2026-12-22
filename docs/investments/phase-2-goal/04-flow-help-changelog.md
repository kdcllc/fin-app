# Task 04: Live prices flow test, help topic and CHANGELOG 0.32.0

## Objective

One end-to-end test proves live prices on a real in-memory book from switch-on to a
stale badge, the Investments help topic explains live prices, and the existing
`## [0.32.0]` CHANGELOG section describes them in place of "Live prices from online
services come in a later version."

## Dependencies

- `01-rust-quotes`, `02-core-refresh`, `03-ui-live-prices`

```yaml
# --- task ownership contract ---
writes:
  - tests/core/price-refresh-flow.test.ts     # new
  - src/help/topics/investments-topics.ts     # live prices section (targeted-insertion)
  - tests/help/help-content.test.ts           # only if a pinned count or keyword list must change
  - tests/help/help-search.test.ts            # only if a pinned search result or count must change
  - CHANGELOG.md                              # edit the existing ## [0.32.0] section only
reads:
  - docs/investments/phase-2-goal/goal.md
  - docs/investments/phase-2-goal/01-rust-quotes.md   # budget numbers, provider behaviour to describe
  - src/core/price-refresh.ts
  - src/core/investments.ts                   # holdings, recordBuy, createBrokerageAccount, addHolding
  - tests/core/investments-flow.test.ts       # flow-test pattern on openTestDb
  - tests/support/test-db.ts
  - src/help/types.ts                         # HelpTopic body kinds
  - src/modules/investments/LivePricesSettings.tsx    # exact on-screen labels to cite in help
  - src/modules/investments/PortfolioPage.tsx
  - .claude/rules/tests.md
depends_on: ["01-rust-quotes", "02-core-refresh", "03-ui-live-prices"]
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: light   # tests and docs; nothing builds on them
```

## Requirements (exhaustive — the evaluator verifies every item)

- [ ] Flow test on `openTestDb()` with a fake `PriceQuotePort` (attempts through
      `memoryAttemptLog()`; invented tickers `ABCD` stock, `EFGH` and `IJKL` mutual
      funds, a gold metal `XAU`; invented prices, keys and dates). The file pins the time zone
      (`process.env.TZ = "America/Chicago"` set in `beforeAll`, restored in `afterAll`,
      as in `tests/core/local-date.test.ts`) because metal dates and "Stale" use the local
      day:
      1. create a brokerage, add holdings, record buys (phase 1 API);
      2. set `quote_source`/`quote_symbol` (Tiingo for both securities, goldprice for gold);
      3. refresh at an injected Tuesday 21:00 ET: three rows stored with the right sources,
         scaled prices and `fetched_at`; `holdings()` market value equals the
         hand-computed BigInt value;
      4. a manual price for `ABCD` on the same date: the next day's refresh leaves the
         manual row unchanged and `holdings()` for that date uses it;
      5. same-day second refresh: the port's `fetch` is not called; 16 minutes later only
         gold is fetched;
      6. Tiingo returns `not_found` for `EFGH` with an Alpha Vantage key set: stored with
         source `alphavantage`;
      6a. Tiingo and Alpha Vantage both return `not_found` for `IJKL`: a
         refresh 15 minutes later makes no call for `IJKL` (summary `waiting`), and the
         next trading day's refresh tries it again;
      7. the port throws `budget_exhausted`: nothing is written, the last prices stay, and
         two trading days later `priceFreshness` is `stale` for the securities;
      8. the port throws `book_read_only`: nothing is written and `stopped` is set;
      9. a security whose `price_scale` is 100 receives `"12.345"`: stored as 1235 with
         `rounded: true`.
- [ ] Help topic "Investments" gains a **Live prices** heading: what it does (daily
      closes for stocks, ETFs and funds from Tiingo after 8 PM Eastern; gold, silver,
      platinum and palladium spot from goldprice.dev, 15 minutes delayed, at most every 15
      minutes; Alpha Vantage when those fail), steps to turn it on (Settings →
      Investments → Live prices; free keys from each provider; set each security's Live
      price and Quote symbol), privacy (only the symbol leaves the computer; keys stay in
      this computer's password store; each computer has its own switch and keys; a book
      opened read-only never fetches), limits (stays inside each free tier and pauses when
      a limit is reached; a symbol a service does not know is tried again only after the next
      close, or the next day for metals), manual prices win for the same date, what
      "Stale" means.
      Keywords add `live prices`, `quotes`, `tiingo`, `gold`, `stale`. The "not in this
      release" list no longer names live prices.
- [ ] CHANGELOG `## [0.32.0]` (date unchanged unless the orchestrator re-dates the
      release): the **Securities and prices** bullet drops "Live prices from online
      services come in a later version." and a new **Live prices** bullet says the above
      in the section's voice (bold UI names, plain sentences); the help bullet mentions
      live prices. No other section changes; the upgrade note stays (no new migration).

## Acceptance Criteria

1. The flow test passes with hand-computed values for every step — verification:
   `npx vitest run tests/core/price-refresh-flow.test.ts`.
2. Help content tests green and the topic renders the new heading — verification:
   `npx vitest run tests/help`.
3. CHANGELOG edit is limited to the 0.32.0 section and the old sentence is gone —
   verification: command output `git diff main -- CHANGELOG.md` shows hunks only between
   `## [0.32.0]` and `## [0.30.0]`, and `grep -c "come in a later version" CHANGELOG.md`
   prints 0 (true positive: the same grep prints 1 on the tree before this task, recorded
   in `docs/investments/phase-2-goal/criteria-evidence.md`).
4. Full suite, lint and typecheck green; Rust suite green — verification: `npm test`,
   `npm run lint`, `npm run typecheck`, `cargo test --manifest-path src-tauri/Cargo.toml`.

## Files to Read

- see `reads` above.

## Files to Create / Change

- Exactly the `writes` list above.

## Constraints

- Must: invented values only (CLAUDE.md rule 6); describe behaviour exactly as built
  (read the finished task 01-03 code, not this plan, for labels and numbers).
- Must NOT: change product code, the version, or any other CHANGELOG section; promise tax
  or investment advice.

## Verification

- Targeted: `npx vitest run tests/core/price-refresh-flow.test.ts tests/help`
- Full (rung 3 via `terminal`): `npm test`, `npm run lint`, `npm run typecheck`, `cargo test`.
