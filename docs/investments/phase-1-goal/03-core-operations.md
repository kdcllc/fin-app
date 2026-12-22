# Task 03: Core investment operations

## Objective

`src/core/investments.ts` records investment transactions through the existing ledger and
keeps lots correct, and `ledger.ts` enforces the quantity rules. No UI in this task.

```yaml
# --- task ownership contract ---
writes:
  - src/core/investments.ts
  - src/core/entities.ts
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
  - src/core/repositories/investment-accounts.ts
  - src/core/change-sets.ts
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
2. FIFO, specific and average basis give hand-computed gains; a sale on the one-year
   anniversary is short-term, the day after is long-term, and 2023-03-01 → 2024-03-01 is
   short-term — verification: unit test.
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
- Editing an investment transaction through the generic editors (register edit dialog,
  proposals/change-sets, payments) is refused in phase 1 with a clear `ValidationError`;
  task 04 gives investments their own editor.

## Resolutions from the plan check (binding; they refine the requirements above)

- **Types:** `Split`/`NewSplit` gain optional `quantity?: number | null`;
  `LedgerAccount`/`NewLedgerAccount` gain optional `commodity_id?: number | null`
  (`entities.ts`). `Split.quantity` and register `quantity`/`running_quantity` are present
  only when non-null or on holding accounts, so existing whole-object assertions hold.
  `transactionShape` (stale-edit guard) includes quantity.
- **Edits/deletes:** `ledger.updateTransaction` / `deleteTransaction` throw `ValidationError`
  when any split is on a commodity account. `investments.ts` adds
  `updateInvestmentTransaction` / `deleteInvestmentTransaction`: inside
  `repos.withTransaction`, snapshot assignments keyed by (close transaction id, lot's open
  transaction id), apply the edit (`replaceTransaction` cascades lots away), call
  `rebuildLots`, restore specific choices; a choice that no longer fits falls back to FIFO.
- **Reconciled sales:** if a later sale's holding or gain split would change and that sale
  is reconciled, the whole edit rolls back with `ReconciledTransactionError` naming the sale.
- **Term:** long-term iff the sale date is after the one-year anniversary of the open date
  (a Feb 29 open date's anniversary is Feb 28).
- **rebuildLots classification** per holding split, in date then id order: every split of
  the transaction has amount 0 → stock split; quantity > 0 and the same transaction has
  quantity < 0 on another account holding the same commodity → transfer in; quantity > 0
  → open a lot; quantity < 0 → close; quantity 0 and amount < 0 → return of capital.
  Buys require cost > 0.
- **Stock split shape:** holding split (amount 0, quantity Δ) + brokerage Cash split
  (amount 0, quantity null); open lots rescale pro rata to Δ with largest-remainder
  rounding so their sum equals the new total.
- **Return of capital:** add `lots.updateCost`; lower remaining cost of open lots pro rata by
  open quantity (largest remainder); excess → long-term gain split; holding split =
  −(basis used), gain split = −(excess).
- **Average cost:** unit cost = remaining open cost ÷ remaining quantity (BigInt, round half
  away from zero); lots consumed FIFO for quantity and term; last assignment takes the
  remaining cost.
- **Sell proceeds:** each assignment's `proceeds_cents` = net proceeds split by quantity
  (largest remainder); gain split = −(net proceeds − cost) on the income account (a loss is
  a positive debit).
- **Transfer in kind:** one transaction, 2 splits (source −cost/−qty, destination
  +cost/+qty, same commodity); source lots close with proceeds = cost; new destination lots
  keep the original open date and cost; `rebuildLots` on the source also rebuilds each
  destination. Realized-gain reports read gain splits, never assignments.
- **Reinvested dividend:** 2 splits: Dividends income −D, holding +D with quantity.
- **Tax-deferred / tax-free brokerages:** dividends, interest, distributions and gains all
  post to Income > Investments > Retirement Gains.
- **Finding accounts by name:** exact name among non-archived children under the
  `root_income` / `root_expense` system accounts; create missing ones non-placeholder.
- **Lots repo:** `assign`'s check-then-insert runs inside `db.transaction`.
- **Atomicity:** each operation's lot writes happen in the same `repos.withTransaction` as
  its `postTransaction`.
- **Generic editors:** `change-sets.ts` loads splits without quantity; with the refusal
  above, an investment transaction cannot be edited there (only read).
