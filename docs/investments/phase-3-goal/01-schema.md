# Task 01: Retirement schema (new migration 0037)

## Objective

A new migration file, `src-tauri/migrations/0037_retirement.sql` (version 37), adds three additive, integer-only tables: an editable
`contribution_limits` table seeded with the 38 IRS-verified rows of the goal's
**Contribution limits seeded by task 01** table, and two tag tables,
`retirement_contributions` and `retirement_distributions`, that mark a ledger transaction as
a contribution to, or a distribution from, a retirement or HSA account for a tax year. The
Rust schema test and a new TS schema test pin the result. No product code changes.

## Dependencies

- none (phases 1 and 2 are on `main`)

```yaml
# --- task ownership contract ---
writes:
  - src-tauri/migrations/0037_retirement.sql     # new: header comment + sections 6-8 and seed rows
  - src-tauri/src/db.rs                          # MIGRATIONS (+37), LATEST_VERSION assertion, EXPECTED_TABLES (+3 names, sorted) and one new seed test
  - tests/core/retirement-schema.test.ts         # new
reads:
  - _memory/work/goals/investments-retirement/goal.md        # seed table + source URLs, Q&A rows P4-P7
  - src-tauri/migrations/0035_investments.sql    # sections 1-5, header and banner style (read only)
  - src-tauri/migrations/0015_ledger_chat.sql    # seeded-table style (tax_lines INSERT)
  - src-tauri/migrations/0009_double_entry_ledger.sql  # transactions(id), accounts(id)
  - src-tauri/src/db.rs                          # MIGRATIONS, EXPECTED_TABLES, test helpers (fresh book, inspect, table_names, index_names)
  - tests/support/test-db.ts                     # openTestDb({ upToVersion }), applyRemainingMigrations
  - tests/core/investment-repositories.test.ts   # TS test style on the 0035 tables
  - .claude/rules/rust-backend.md
  - .claude/rules/tests.md
depends_on: []
depends_on_external: []
owner: implementer
rewrite_semantics: targeted-insertion   # db.rs: insert only; the new migration and test file whole-file
eval_depth: full   # contract task: tasks 02-05 build on the table names, columns, CHECK lists and seed rows
```

## Requirements (exhaustive — the evaluator verifies every item)

### Migration text (new file `0037_retirement.sql`; its sections are numbered 6-8 to continue 0035's investment sections)
- [ ] A header comment in 0035's style says the migration holds retirement contribution
      limits and contribution/distribution tags (phase 3), additive and integer-only. No
      existing migration file changes.
- [ ] **Section 6 `contribution_limits`**:
      `id INTEGER PRIMARY KEY`, `tax_year INTEGER NOT NULL CHECK (tax_year BETWEEN 2000 AND 2100)`,
      `limit_kind TEXT NOT NULL CHECK (limit_kind IN ('elective_deferral',
      'elective_catch_up_50', 'elective_catch_up_60_63', 'deferral_457b', 'simple_deferral',
      'simple_catch_up_50', 'simple_catch_up_60_63', 'ira', 'ira_catch_up_50', 'hsa_self',
      'hsa_family', 'hsa_catch_up_55', 'annual_additions'))`,
      `amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0)`, `source_url TEXT`,
      `edited INTEGER NOT NULL DEFAULT 0 CHECK (edited IN (0, 1))`,
      `UNIQUE (tax_year, limit_kind)`. A comment says the rows are the user's to edit,
      `edited = 1` marks a row the user changed or added, and `source_url` is where a seeded
      value was read.
- [ ] **Seed**: exactly the 38 rows of the goal's seed table (13 kinds × 2025, 2026, 2027,
      minus `hsa_catch_up_55` for 2027), `amount_cents` = dollars × 100 (e.g. 24,500 →
      `2450000`), `edited = 0`, `source_url` exactly the goal's URL for that row's year and
      kind. One comment line above each year's block names the IRS document. A comment
      records that 2027 `hsa_catch_up_55` is not seeded because no 2027 IRS page read states it.
- [ ] **Section 7 `retirement_contributions`**: `id INTEGER PRIMARY KEY`,
      `transaction_id INTEGER NOT NULL REFERENCES transactions (id) ON DELETE CASCADE`,
      `account_id INTEGER NOT NULL REFERENCES investment_accounts (account_id) ON DELETE CASCADE`
      (the placeholder retirement/HSA account, not its Cash child),
      `kind TEXT NOT NULL CHECK (kind IN ('employee_deferral', 'personal', 'employer', 'rollover_in'))`,
      `tax_year INTEGER NOT NULL CHECK (tax_year BETWEEN 2000 AND 2100)`,
      `UNIQUE (transaction_id, account_id)`; index `idx_retirement_contributions_account_year`
      on `(account_id, tax_year)` and `idx_retirement_contributions_tax_year` on `(tax_year)`.
      A comment states there is **no amount column**: the amount is the net of the
      transaction's splits on the account and its sub-accounts (Q&A row P4).
- [ ] **Section 8 `retirement_distributions`**: same shape with
      `kind IN ('qualified', 'early', 'rollover', 'rmd')`, indexes
      `idx_retirement_distributions_account_year` and `idx_retirement_distributions_tax_year`.
- [ ] No REAL/FLOAT/DOUBLE/NUMERIC column, no trigger, no view, no change to an existing
      table, no `ALTER TABLE`; `MIGRATIONS` in `db.rs` gains `(37, include_str!("../migrations/0037_retirement.sql"))`
      and the `LATEST_VERSION` assertion says 37.

### Rust (`src-tauri/src/db.rs`, tests module only)
- [ ] `EXPECTED_TABLES` gains `"contribution_limits"`, `"retirement_contributions"`,
      `"retirement_distributions"` in sorted position; its doc comment says 0001-0037.
- [ ] One new `#[test]` on a fresh temp book: `contribution_limits` has 38 rows; the 2026
      `ira` row is `750000` with source URL starting `https://www.irs.gov/`; no 2027
      `hsa_catch_up_55` row; the four new indexes exist; inserting a duplicate
      `(tax_year, limit_kind)` fails.

### TypeScript (`tests/core/retirement-schema.test.ts`, new)
- [ ] On `openTestDb()`: the three tables and four indexes exist; 38 seed rows; per year the
      kind set is exact; every `source_url` starts with `https://www.irs.gov/`; `edited` is 0
      on all seeds; spot rows hand-checked against the goal table: 2025 `elective_deferral`
      2350000, 2026 `annual_additions` 7200000, 2027 `hsa_family` 900000,
      2026 `elective_catch_up_60_63` 1125000.
- [ ] CHECKs reject: an unknown `limit_kind`, `amount_cents` −1, `tax_year` 1999, `edited` 2,
      an unknown contribution/distribution `kind`, a duplicate `(transaction_id, account_id)`.
- [ ] FKs (`PRAGMA foreign_keys = ON`, as the adapter runs): a tag for a missing transaction
      or a non-investment account is refused; deleting the transaction deletes its tags;
      deleting the `investment_accounts` row (or its account) deletes its tags. Values are
      invented (accounts named like "Sample IRA", amounts like 123456).
- [ ] Upgrade path: `openTestDb({ upToVersion: 36 })` with one invented account and
      transaction, then `applyRemainingMigrations()`: the old rows are unchanged and the new
      tables exist with 38 seeds.

## Acceptance Criteria

1. Schema and seeds as specified — verification: unit test
   (`npx vitest run tests/core/retirement-schema.test.ts`).
2. Rust schema test and the new seed test pass; clippy clean — verification:
   `cargo test --manifest-path src-tauri/Cargo.toml db::` and
   `cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings`.
3. No floating-point column type in code lines of the migration — verification: command
   output `grep -vE '^\s*--' src-tauri/migrations/0037_retirement.sql | grep -niE '\b(REAL|FLOAT|DOUBLE|NUMERIC)\b'`
   prints nothing (exit 1); true negative and true positive recorded in
   `_memory/work/goals/investments-retirement/criteria-evidence.md`.
4. Existing migrations unchanged — verification: command output
   `git diff --exit-code 96ec718 -- src-tauri/migrations/0035_investments.sql src-tauri/migrations/0036_keyless_price_sources.sql`
   exits 0.
5. Existing suites unchanged and green — verification: `npm test`, `cargo test`
   (rung 3 via `terminal`).

## Files to Read

- see `reads` above.

## Files to Create / Change

- Exactly the `writes` list above.

## Constraints

- Must: integers only; seed values and URLs exactly as in goal.md (public IRS figures, not
  user data); invented values in tests (CLAUDE.md rule 6).
- Must NOT: edit an existing migration, add any migration other than 0037, touch any `src/` file, or run the app / `tauri dev`.

## Verification

- Targeted: `npx vitest run tests/core/retirement-schema.test.ts tests/core/investment-repositories.test.ts tests/core/schema.test.ts`;
  `cargo test --manifest-path src-tauri/Cargo.toml db::`
- Full (rung 3 via `terminal`): `npm test`, `cargo test`, `cargo clippy -- -D warnings`.
