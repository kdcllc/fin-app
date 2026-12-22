# Goal: investments-foundation (phase 1 of the investment module)

## Problem Statement

fin-app keeps every amount in cents and cannot count shares, so stocks, ETFs, funds,
retirement accounts and precious metals cannot be tracked. Phase 1 adds the ledger
foundation (securities, quantities on splits, lots, prices) and enough screens to record
buys, sells, dividends and splits in a taxable brokerage account and see holdings at
manual prices. Later phases add live prices, retirement, metals, import and reports.

Research brief: `_memory/research/investment-module.md`.

## Discovery Summary (Phase 1 Q&A)

The user said on 2026-12-21 to start phase 1 (budget about $15 USD, stop by 11:00 AM
Eastern). The answers below are the plan's recommended defaults; rows 1, 6, 7 and 8 are
the plan's open decisions; the user confirmed them on 2026-12-21 ("you can continue with dev work").

| # | Question | Answer |
|---|----------|--------|
| 1 | Ledger approach | Quantities in the ledger, GnuCash style (confirmed) |
| 2 | Schema change style | Additive only: new tables, nullable columns, no rebuild |
| 3 | Gains | Realized gains posted on sale; unrealized computed in reports only |
| 4 | Cost basis | FIFO default, specific lot in the Sell dialog, average for mutual funds |
| 5 | Prices in phase 1 | Manual and transaction prices only; live prices are phase 2 |
| 6 | Price services for phase 2 | Tiingo + goldprice.dev, Alpha Vantage fallback, keys per computer (confirmed) |
| 7 | Phase order | Foundation and stocks, then live prices (confirmed) |
| 8 | Out of first release | Crypto, options, individual bonds, non-USD securities (confirmed) |
| 9 | Version | 0.31.0 if main is still 0.30.0 when phase 1 ships (another agent also works on fin-app) |
| 10 | Docs / PR | align_docs yes (help topic, README line); pull request yes, draft until done |

## Recalled memory

none (recall not run; `_kit/memory.sh` was not emitted in this clone)

## Success Criteria

- [ ] A book opened by this version upgrades to schema 34 with every existing row unchanged.
- [ ] The user can create a brokerage account, add a security, and record buy, sell,
      dividend, reinvested dividend, split and fee transactions that balance in cents.
- [ ] A sale closes lots (FIFO or picked), posts realized gain short/long term, and the
      register shows Shares, Price and Share balance for holding accounts.
- [ ] A Portfolio page lists holdings with quantity, cost basis, last price (manual or
      transaction), market value and unrealized gain, using BigInt math.
- [ ] Existing screens (register, search, reconcile, reports, GnuCash sync, Ask) behave
      as before for books with no investments.

## Constraints

- CLAUDE.md non-negotiables (integer cents, SQL only in src/core, invented test data,
  CHANGELOG with the version bump) and the hard token limits (5 tasks, 20 runs).
- Valuation and lot math in BigInt (TS) / i128 (Rust); prices upserted, never duplicated.

```yaml
phases:
  align_docs: true
  pull_request: true
  ladder: escalate
  parallel: true
  qa: skip
  trace: planner
```

## Out of Scope

- Live prices, retirement views, metals details, imports, net worth/allocation/performance
  reports (phases 2-6). Wash sales, spin-offs, options, crypto, non-USD securities.

## Searches

To be run by `terminal` at resume (Phase 2 not finished): every query on `splits` and
`accounts` in `src/` and `src-tauri/src/` that tasks 02-04 could affect. Task 01's
evaluator found no `SELECT *` or column-less INSERT on those tables outside test inputs.

## Consumers

To be filled at resume from the searches above.

## Tasks (dependency order)

| # | Task file | Layer | Depends on | State |
|---|-----------|-------|------------|-------|
| 01 | `01-schema.md` | SQLite migration | — | built, evaluated PASS (with notes) |
| 02 | `02-core-contract.md` | TypeScript core | 01 | built, evaluated PASS (with notes); vitest runs in CI |
| 03 | `03-core-operations.md` | TypeScript core | 02 | built, evaluated PASS after one fix; CI green |
| 04 | `04-ui-module.md` | React UI | 03 | built (cut scope), evaluated PASS (with notes), 3 line-patches applied |
| 05 | `05-tests-release.md` | dialogs, editing, help, release | all | built, reviewed PASS (with notes), transfer-edit fix rechecked PASS |
