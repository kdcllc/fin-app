# Handoff — investments-foundation (phase 1)

Last updated 2026-12-21 ~15:40 UTC, end of the first working window (user budget about
$15 USD, stop by 11:00 AM Eastern). The user confirmed the four plan choices
("you can continue with dev work").

## Done

- Research brief: `_memory/research/investment-module.md` (indexed in `_memory/research/README.md`).
- Goal and five task files in this folder. To resume with `/feature resume investments-foundation`,
  copy this folder into `_memory/work/goals/investments-foundation/` (`_memory/work/` is gitignored).
- Task 01 (schema): `src-tauri/migrations/0034_investments.sql` + `src-tauri/src/db.rs`.
  Check script 64/64; evaluator PASS (with notes); Rust tests and clippy green in CI.
- Task 02 (core contract): `src/core/investment-types.ts`, `src/core/money-math.ts`,
  `src/core/repositories/{commodities,prices,lots,investment-accounts}.ts`, wiring in
  `src/core/index.ts`, `divRoundHalfAway` moved from `invoice-math.ts`; tests
  `tests/core/money-math.test.ts`, `tests/core/investment-repositories.test.ts`.
  SQL checked in sqlite3; evaluator PASS (with notes). Vitest, typecheck and lint were not
  run locally (no node_modules); the PR's CI is the first run.
- Barrel names: the investment `TaxTreatment` is named `InvestmentTaxTreatment`
  (the name-collision test forbids a second `TaxTreatment` in src/core); its list is `INVESTMENT_TAX_TREATMENTS`.
- Agent runs used: 4 of 20 (2 implementers, 2 evaluators), about 0.75M agent tokens.

- Task 03 (operations), 2026-12-21 evening: `src/core/investments.ts` (brokerage and
  holding accounts; buy, sell FIFO/specific/average, dividend, interest, reinvested
  dividend, capital gain distribution, return of capital, stock split, fee, transfer in
  kind; `rebuildLots`, `updateInvestmentTransaction`, `deleteInvestmentTransaction`,
  `holdings`, `marketValue`, `unrealizedGain`), quantity rules in `ledger.ts`, lots repo
  additions; 35 tests in `tests/core/investments-*.test.ts`. Plan check, build, review
  (one structural fix: average-cost pool re-spread), recheck PASS. 5 agent runs, ~1.07M tokens.

- Task 04 (UI), 2026-12-21 night: `src/modules/investments/` (Portfolio, holding detail,
  Securities and prices, Add brokerage / Buy / Sell / Edit Buy dialogs, exact decimal input,
  dashboard and Settings cards), register Shares/Price/Share balance columns and routing of
  investment edits/deletes, ESLint isolation. Plan check cut scope (other dialogs and help
  moved to task 05); review PASS (with notes); 3 line-patches applied. 6,673 tests, lint
  and typecheck green locally. 4 agent runs, ~0.84M tokens. No dev-build screen check yet.

- Task 05, 2026-12-21 night: activity dialogs (dividend, interest, reinvest, capital gain
  distribution, return of capital, split, fee, transfer in kind), editing every kind
  (`investmentInputOf`, `replaceInvestmentTransaction`, transfer edits rebuild once after
  delete+record), Investments help topic (`src/help/topics/investments-topics.ts`), flow test
  from a v33 book, version 0.31.0 + CHANGELOG. 5 agent runs, ~1.0M tokens.

Phase 1 is complete on draft PR 76. Nothing is merged; merging is the user's call.

## Next (resume here)

Updated 2026-12-22. The user asked to wrap up and merge PR 76, so phase 1 ships alone as
**0.32.0** (main took 0.31.0 from PR 77, which also used migration 34; the investments
schema is now `src-tauri/migrations/0035_investments.sql`, version 35).

Because 0035 ships in 0.32.0, later phases must add **new** migration files (0036 onward).
The phase 3 and 4 specs still say "extend 0034"; fix that when you resume them.

Left for later, in order:

1. **Phase 2, live prices.** Specs in `docs/investments/phase-2-goal/` passed their plan
   check. Task 01 (Rust `price_quotes.rs`: Tiingo, goldprice.dev, Alpha Vantage adapters,
   budget guard, keychain keys, 5 commands, 47 tests) is built but **not reviewed**; it is
   parked on branch `feat/investments-live-prices` (commit e148a42, based on the docs
   commits, before the main merge). Next: rebase that branch on main, run the task 01
   evaluator, then tasks 02-04. Error message wording in its IPC fixture is the contract
   task 02 must match.
2. **Phase 3, retirement.** Specs in `docs/investments/phase-3-goal/`; plan check returned
   NEEDS REVISION: rename `parsePercentToBp` (collides with business-parse), fill
   criteria-evidence for every command criterion, scope the `900000` grep to phase 3
   files, add a BigInt `percent` field for progress bars; note P6/P7 SEP inconsistency.
3. **Phase 4, metals.** Specs in `docs/investments/phase-4-goal/`; no plan check yet.
4. **Phase 5 import** and **phase 6 reports**: not specified yet (see the research brief).
5. Still no dev-build screen check of the phase 1 screens.

## Follow-ups from evaluations (carry into tasks 03-05)

- Valuation and lot math must use BigInt / i128 (quantity x price passes 2^53 at ~$9,007).
- Live price refresh (phase 2) must upsert; `prices.upsert` without `fetched_at` overwrites it with NULL.
- `lots` repo lacks update/delete, list-all-by-account and assignments-by-close-split; task 03
  needs them for editing or undoing a sale and for realized-gain reports.
- `lots.assign` reads then inserts: document or enforce running it inside `withTransaction`.
- `prices.latest` comment says "most recently stored wins" but ties break on `id DESC`
  (an upsert keeps the old id): fix the comment or order by `fetched_at`.
- `commodities.update` can change `quantity_scale`/`price_scale`/`kind` after prices or lots
  exist; guard it (reject when referenced).
- `lots.assign` rejects negative `cost_cents` though the SQL allows it; revisit if needed.
- No date-format checks on `prices.date` / `lots.open_date`; `investment_accounts` kind and
  retirement_type pairing is enforced in the repository.

## Notes from task 03 review (carry into task 04)

- `lots.cost_cents` is adjusted basis (return of capital and average-cost re-spread change
  it), not purchase price: a screen showing purchase cost must read the opening split.
- Specific-lot choices are inferred on edit (a sale counts as specific when its lots differ
  from FIFO); a specific pick that equals FIFO is not kept if a backdated buy appears later.
  Task 04's sell editor should say so or store choices.
- A sale with zero basis sold for $0 net would be read as a reverse split on rebuild; rare.
- Generic register edit, proposals and payments paths refuse investment transactions;
  task 04 needs its own edit dialog that calls `updateInvestmentTransaction`.
- `getRegister` on holding accounts and `holdings()` replay per row/account: fine for
  phase 1, revisit if large books feel slow.

## Notes from task 04 review (carry into task 05)

- SellDialog labels the default as "Oldest first (FIFO)" whenever the account method is not
  `specific`; when brokerage method choice is added, label `average` correctly.
- `parseScaled` drops every comma ("1,2,3" reads as 123): lenient, consider stricter grouping.
- Nav group "Investments" sits after Business and Bills & insurance (install order).
- Edit Buy edits shares, total cost (fee included), date and memo; core stores one total.

## Notes from task 05 review

- The register opens the generic editor for cash-only investment entries (dividend,
  interest, fee, cash distribution); safe, but they don't open the module's dialog there.
- Edits save a new transaction id: cleared state resets and receipt links need relinking
  (said in the CHANGELOG).
- Untested edges: editing a transfer that uses chosen lots, changing its destination, or
  changing a transfer into another kind.
