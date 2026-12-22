# Task 05: Metals flow test, help topic and CHANGELOG

## Objective

One end-to-end flow test proves phase 4 on a real in-memory book upgraded from v33; the
Investments help topic gains a **Precious metals** section and no longer lists metal
details as missing; the existing `## [0.32.0]` CHANGELOG section gains the phase 4 lines.

## Dependencies

- `01-schema`, `02-core-contract`, `03-core-operations`, `04-ui-metals`
- **External (phase 3):** `investments-retirement` task `05-flow-help-changelog` must be
  committed first: it is the last earlier writer of `src/help/topics/investments-topics.ts`,
  `CHANGELOG.md` and the two help tests (phase 2's task 04 wrote them before it). Start
  from the finished text and add to it; never undo a phase 2 or phase 3 line.

```yaml
# --- task ownership contract ---
writes:
  - tests/core/metals-flow.test.ts           # new
  - src/help/topics/investments-topics.ts    # Precious metals section; "Not in this release" list (targeted-insertion)
  - tests/help/help-content.test.ts          # only if a pinned count or keyword list must change
  - tests/help/help-search.test.ts           # only if a pinned search result or count must change
  - CHANGELOG.md                             # edit the existing ## [0.32.0] section only
reads:
  - docs/investments/phase-4-goal/goal.md
  - src/core/metals.ts                       # finished task 03 code: names, messages, rules
  - src/core/metal-math.ts
  - src/core/metal-valuation.ts
  - src/core/investments.ts                  # createBrokerageAccount, recordSell, holdings
  - tests/core/investments-flow.test.ts      # flow-test pattern on openTestDb (v33 book upgrade)
  - tests/core/retirement-flow.test.ts       # phase 3's flow test (style)
  - tests/support/test-db.ts
  - src/help/types.ts                        # HelpTopic body kinds
  - src/modules/investments/MetalsPage.tsx          # exact on-screen labels to cite
  - src/modules/investments/MetalProductDialog.tsx
  - src/modules/investments/MetalBuyDialog.tsx
  - src/modules/investments/MoveMetalDialog.tsx
  - src/modules/investments/SpotPriceDialog.tsx
  - src/modules/investments/MetalLocationDialog.tsx
  - .claude/rules/tests.md
depends_on: ["01-schema", "02-core-contract", "03-core-operations", "04-ui-metals"]
depends_on_external: ["investments-retirement/05-flow-help-changelog"]
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: light   # tests and docs; nothing builds on them
```

## Requirements (exhaustive — the evaluator verifies every item)

- [ ] Flow test on `openTestDb({ upToVersion: 33 })` with an invented checking account and
      one invented transaction, then `applyRemainingMigrations()`; all names, amounts and
      dates invented ("Sample Checking", "Sample Home Safe", "Sample Bank Box",
      "Sample Gold Coin 1 oz", "Sample Silver Bar 1 kg", "Sample Rare Coin"):
      1. create two locations and three products: a 1 troy oz gold coin (fineness
         "916.7" parsed with `parseFineness`), a 1,000 g silver bar (fineness "0.999",
         fine from gross with `fineFromGross`) and a numismatic gold coin valued by
         **My prices**;
      2. set gold and silver spot prices for two dates with `setSpotPrice`;
      3. buy coins and a bar paid from checking (funding transfer + buy, each balanced);
         one buy on a day without a spot price;
      4. `metalLots`: hand-computed melt at purchase, premium and premium bp per lot; the
         lot without a spot shows null premium;
      5. move part of a lot to the bank box: no income split, lot dates and basis kept,
         premium totals unchanged by the move;
      6. sell pieces with `recordSell`: short-term gain posted (phase 1 behaviour); a sale
         after the one-year anniversary is long term;
      7. `metalsOverview` on a later date: fine ounces per metal (exact, shown to 4
         decimals), melt per row and totals by metal and by location as hand-computed
         BigInt sums; the numismatic coin valued at its manual price, then at melt after
         `updateMetalProduct` switches its **Value by** to melt;
      8. `holdings()` includes the metals at the same values as the overview;
      9. a v33 book's existing rows are unchanged after the upgrade; the commodity
         `collectible` flag is 1 on the products and 0 on the spot commodities.
- [ ] Help topic "Investments": a **Precious metals** heading that explains, in the topic's
      voice and with the exact on-screen labels from the finished task 04 files: products
      (metal, form, fineness typed as 0.9999 or 999.9, fine weight in troy ounces or grams,
      fine from gross weight), spot prices (typed, or live from goldprice.dev when live
      prices are on; manual wins on the same date), melt value = pieces × fine ounces ×
      spot, locations (home safe, bank box, depository; **Paid from**; sale money lands in
      the location's Cash), moves that are not sales, premium over melt (needs the spot
      price for the purchase day), **Value by** **My prices** for numismatic pieces, the
      **Collectible** flag kept for a later capital gains report, and that the **Sell**
      dialog's share count is the number of pieces. Keywords add `metals`, `gold`,
      `silver`, `platinum`, `palladium`, `bullion`, `melt`, `spot`, `premium`. The
      "Not in this release" list drops "Details for precious metals, such as weight and
      purity." and keeps every other line phase 2 and 3 left.
- [ ] CHANGELOG `## [0.32.0]` (date unchanged unless the orchestrator re-dates the
      release): a new **Precious metals** bullet (products with fineness and weight in
      troy ounces or grams, pieces, spot prices, melt value), a **Storage places** bullet
      (locations, buy paid from another account, moves that keep date and cost), a
      **Premium over melt** bullet (per lot when the day's spot is known), and a
      **Metals page** bullet; the help bullet mentions precious metals; the upgrade note's
      parenthesis also names metal product details. Bold UI names, plain sentences, same
      voice as the section. No other section changes.

## Acceptance Criteria

1. The flow test passes with hand-computed values for every step — verification:
   `npx vitest run tests/core/metals-flow.test.ts`.
2. Help content tests green and the topic renders the new heading — verification:
   `npx vitest run tests/help`.
3. The old "not in this release" line is gone — verification: command output
   `grep -c "Details for precious metals" src/help/topics/investments-topics.ts` prints 0
   (true positive: prints 1 before this task, recorded in `criteria-evidence.md`).
4. CHANGELOG edit is limited to the 0.32.0 section — verification: command output
   `git diff HEAD~1 HEAD -- CHANGELOG.md` on the task commit shows hunks only between
   `## [0.32.0]` and the next `## [` heading.
5. Full suite, lint, typecheck and Rust suite green — verification: `npm test`,
   `npm run lint`, `npm run typecheck`, `cargo test --manifest-path src-tauri/Cargo.toml`.

## Files to Read

- see `reads` above.

## Files to Create / Change

- Exactly the `writes` list above.

## Constraints

- Must: invented values only (CLAUDE.md rule 6); describe behaviour exactly as built (read
  the finished task 02-04 code, not this plan, for labels, messages and numbers); keep
  phase 2's and phase 3's help and CHANGELOG lines intact.
- Must NOT: change product code, the version or any other CHANGELOG section; promise tax or
  investment advice (the collectible flag is described as data kept for a later report).

## Verification

- Targeted: `npx vitest run tests/core/metals-flow.test.ts tests/help`
- Full (rung 3 via `terminal`): `npm test`, `npm run lint`, `npm run typecheck`, `cargo test`.
