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

## Next (resume here)

1. If CI's "Lint, Typecheck, and Vitest" is red on the task 02 commit, fix that first.
2. Finish /feature Phase 2 bookkeeping: run the Searches with `terminal`, fill Consumers,
   Phase 3 goal evaluation, then the run/token estimate to the user (CLAUDE.md limits).
3. Task 03 (core operations), task 04 (UI module), task 05 (tests, 0.31.0 notes).
   No version bump yet. No merge without the user's word.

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
