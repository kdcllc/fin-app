# Handoff — investments-foundation (phase 1)

Last updated 2026-12-21, end of the first working window (user budget about $15 USD,
stop by 11:00 AM Eastern).

## Done

- Research brief: `_memory/research/investment-module.md` (indexed in `_memory/research/README.md`).
- Goal and five task files in this folder (copy into `_memory/work/goals/investments-foundation/`
  to resume with `/feature resume investments-foundation`; `_memory/work/` is gitignored).
- Task 01 built: `src-tauri/migrations/0034_investments.sql` + `src-tauri/src/db.rs`
  (migration 34 registered, version assertion 34, `EXPECTED_TABLES` updated).
  Check script (python sqlite3, not in the repo): 64 passed, 0 failed.
  Independent evaluation: PASS (with notes), no required fixes. `cargo test` runs in CI.
- Agent runs used: 2 of 20 (implementer, evaluator), about 0.36M agent tokens.

## Not done yet (resume here)

1. Confirm the four open decisions with the user (goal.md rows 1, 6, 7, 8).
2. Phase 2 of /feature properly: prune/recall, run the Searches with `terminal`, fill
   Consumers, then Phase 3 goal evaluation, then the run/token estimate to the user.
3. Tasks 02-05. No version bump yet; 0.31.0 when phase 1 ships, if main is still 0.30.0.

## Evaluator notes on task 01 (carry into later tasks)

- quantity x price at default scales passes 2^53 at about $9,007 and i64 at about $9.2M:
  use BigInt (TS) / i128 (Rust) for valuation and lot math (tasks 02-03, phases 2 and 6).
- Live price refresh must upsert (`ON CONFLICT ... DO UPDATE`), never plain insert (phase 2).
- `investment_accounts` allows a retirement_type on a non-retirement kind; guard it in the
  repository (task 02).
- `lots.account_id`/`commodity_id` and `accounts.commodity_id` have no ON DELETE: deleting a
  commodity or account in use fails with a foreign key error (intended).
- No date-format CHECK on `prices.date` / `lots.open_date` (matches ledger style).
