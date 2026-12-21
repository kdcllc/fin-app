# Task 03: Core investment operations

## Objective

`src/core/investments.ts` records investment transactions through the existing ledger and
keeps lots correct, and `ledger.ts` enforces the quantity rules. No UI in this task.

```yaml
# --- task ownership contract ---
writes:
  - src/core/investments.ts
  - src/core/ledger.ts
  - src/core/repositories/ledger.ts
  - src/core/repositories/lots.ts
  - src/core/repositories/commodities.ts
  - src/core/repositories/prices.ts
  - src/core/index.ts
  - tests/core/investments-operations.test.ts
  - tests/core/investments-lots.test.ts
reads:
  - src/core/investment-types.ts
  - src/core/money-math.ts
  - src-tauri/migrations/0034_investments.sql
  - _memory/research/investment-module.md
  - docs/investments/phase-1-goal/HANDOFF.md
depends_on: ["02-core-contract"]
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: full   # consumers in task 04
```

## Requirements (exhaustive — the evaluator verifies every item)

- [ ] `createBrokerageAccount(repos, {name, kind, retirementType?, taxTreatment?, institution?})`:
      ASSET placeholder under the asset root + a non-placeholder `Cash` child + an
      `investment_accounts` row, in one transaction.
- [ ] `addHolding(repos, brokerageId, commodityId)`: child ASSET account with
      `commodity_id` set (one holding account per commodity per brokerage; reuse if present).
- [ ] Income accounts found or created by name, lazily: Income > Investments > Dividends,
      Interest, Capital Gains > Short-term, Long-term; tax-deferred and tax-free brokerages
      post gains to Income > Investments > Retirement Gains instead. No schema change.
- [ ] Operations, each one balanced ledger transaction posted through `postTransaction`:
      buy (cash -cost incl. fee; holding +cost, +quantity; opens a lot), sell (FIFO default,
      `specific` with chosen lots, `average` allowed only for mutual_fund; holding -lot cost,
      -quantity; cash +proceeds net of fee; gain/loss to short-term (<= 365 days) or
      long-term), cash dividend, interest, reinvested dividend (dividend + buy, one
      transaction, opens a lot), capital gain distribution (short/long income), return of
      capital (reduces open lots' basis pro rata, never below 0; excess is long-term gain),
      split / reverse split (quantity-only split rows with amount 0; lots rescaled, basis
      unchanged), fee (cash out to an expense account found/created as Expenses >
      Investment Fees), transfer in kind between two brokerages (lots move with dates and
      basis, value moves at cost).
- [ ] `postTransaction` validation: a split on an account with `commodity_id` must carry a
      non-null `quantity`; a split on any other account must have `quantity` null.
      Existing callers and existing tests are unaffected (quantity is optional in inputs).
- [ ] Editing or deleting a transaction that opened or closed lots recomputes that
      account's lots and assignments from its splits in date order (one function,
      `rebuildLots(repos, accountId)`), and re-posts the affected realized-gain splits.
      Reconciled-history rules in `ledger.ts` still apply.
- [ ] Lots repository gains what the task 02 review asked for: `listByAccount` (all, closed
      included), `listAssignmentsByCloseSplit`, `deleteForAccount`, and a note or wrapper
      making `assign` run inside `withTransaction`.
- [ ] `commodities.update` rejects a change of `quantity_scale`, `price_scale` or `kind`
      once prices, lots or holding accounts reference the commodity.
- [ ] `prices.latest` doc comment matches its real tie-break.
- [ ] `holdings(repos, {accountId?, asOf})`, `marketValue` and `unrealizedGain`, using
      `prices.latest` and `valueCents` (BigInt); a holding with no price reports value null,
      never 0.
- [ ] Register rows expose `quantity` and running share balance for holding accounts.
- [ ] Integer cents and scaled integers only; no floats. Errors use the existing error classes.

## Acceptance Criteria

1. Each operation balances in cents and sets quantities as specified — verification: unit test.
2. FIFO, specific and average basis give hand-computed gains; 365 vs 366 days splits short
   and long term correctly — verification: unit test.
3. Editing an earlier buy's price changes the later sale's realized gain consistently, and
   deleting the sale reopens its lots — verification: unit test.
4. A split doubles open lot quantities and keeps basis; a return of capital lowers basis —
   verification: unit test.
5. `postTransaction` rejects a holding split without quantity and a cash split with one —
   verification: unit test.
6. Existing tests unchanged and green; lint and typecheck green — verification: CI on PR 76
   (`node_modules` is not installed in the build session).

## Constraints

- Must: reuse `postTransaction`, `updateTransaction`, `deleteTransaction`, `valueCents`;
  invented test data only (CLAUDE.md rule 6); keep the export-name-collision test green
  (no name already exported elsewhere in `src/core`).
- Must NOT: change the schema, touch UI files, or change behaviour for books without investments.
