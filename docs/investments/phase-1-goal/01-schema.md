# Task 01: Investment schema (migration 0034)

## Objective

The book schema can hold securities, metal products, investment account details, share
quantities on splits, prices and lots, without changing any existing row or screen.
Every addition is additive (new tables, nullable columns), so no table is rebuilt.

## Dependencies

- none

```yaml
# --- task ownership contract ---
writes:
  - src-tauri/migrations/0034_investments.sql
  - src-tauri/src/db.rs
reads:
  - src-tauri/migrations/0009_double_entry_ledger.sql
  - src-tauri/migrations/0032_book_settings.sql
  - _memory/research/investment-module.md
depends_on: []
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: full   # contract task: every later task builds on these tables
```

## Requirements (exhaustive — the evaluator verifies every item)

- [ ] `0034_investments.sql` creates `commodities`: id, kind (stock, etf, mutual_fund, bond,
      cash_equivalent, metal, other), symbol (nullable), name, exchange, cusip,
      quantity_scale (power of ten, default 1000000), price_scale (> 0, default 1000000),
      quote_source (none, tiingo, alphavantage, goldprice, metalcharts; default none),
      quote_symbol, collectible (0/1), archived (0/1), created_at; partial unique index on
      (kind, symbol) where symbol is not null.
- [ ] Adds nullable `accounts.commodity_id` (references commodities) and nullable
      `splits.quantity` with `ALTER TABLE ... ADD COLUMN`; existing rows keep NULL.
- [ ] Creates `investment_accounts` (account_id PK → accounts ON DELETE CASCADE; kind
      brokerage/retirement/metals_vault/hsa; retirement_type nullable list: 401k, 403b,
      457b, roth_401k, traditional_ira, roth_ira, sep_ira, simple_ira, hsa; tax_treatment
      taxable/tax_deferred/tax_free default taxable; institution; cost_basis_method
      fifo/specific/average default fifo; CHECK that kind = retirement needs a retirement_type).
- [ ] Creates `prices` (commodity_id → commodities ON DELETE CASCADE, date TEXT, price
      INTEGER >= 0 scaled by price_scale, source manual/transaction/tiingo/alphavantage/
      goldprice/metalcharts/import/gnucash, fetched_at; UNIQUE (commodity_id, date, source);
      index on (commodity_id, date)).
- [ ] Creates `lots` (account_id, commodity_id, open_split_id → splits ON DELETE CASCADE,
      open_date, quantity INTEGER > 0, cost_cents INTEGER >= 0) and `lot_assignments`
      (lot_id → lots ON DELETE CASCADE, close_split_id → splits ON DELETE CASCADE,
      quantity > 0, cost_cents, proceeds_cents, term short/long), with indexes on their
      foreign keys.
- [ ] No REAL/FLOAT column anywhere (CLAUDE.md non-negotiable 1).
- [ ] `src-tauri/src/db.rs`: migration 34 registered in `MIGRATIONS` after 33, and the
      latest-version test assertion updated from 33 to 34.

## Acceptance Criteria

1. All 34 migration files apply in order to an empty SQLite database with foreign keys on,
   and `PRAGMA foreign_key_check` returns no rows — verification: command output
   (python3 sqlite3 script, prints pass/fail and counts only).
2. A database at version 33 holding an invented account, transaction and two splits upgrades
   to 34 with those rows unchanged and `quantity`/`commodity_id` NULL — verification:
   command output (same script).
3. Each CHECK rejects a bad value (bad kind, retirement without type, negative price,
   zero lot quantity, duplicate price per commodity/date/source) — verification: command
   output (same script, true positive and true negative per check).
4. `grep -n "0034_investments" src-tauri/src/db.rs` finds the registration and the version
   assertion reads 34 — verification: command output. `cargo test` runs in CI on the PR.

## Files to Read

- `src-tauri/migrations/0009_double_entry_ledger.sql` — ledger tables and style
- `src-tauri/src/db.rs` — `MIGRATIONS` list and `LATEST_VERSION` test (around line 1343)

## Files to Create / Change

- `src-tauri/migrations/0034_investments.sql` — new
- `src-tauri/src/db.rs` — register migration 34; update version assertion

## Constraints

- Must: integer columns for money, quantities and prices; additive changes only.
- Must NOT: rebuild `accounts` or `splits`; touch any other file; use real financial data.

## Verification

- `python3 -I <script outside the repo> /home/claude/fin-app/src-tauri/migrations`
