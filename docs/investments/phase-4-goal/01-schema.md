# Task 01: Metals schema (extend migration 0034)

> **Revised 2026-12-22:** the table goes into a new migration file `0037_metal_products.sql` (registered as version 37), not into 0034; reconcile the writes, criteria and version lines below in the plan check. The table gains the P16 columns shown in the SQL.

## Objective

Migration 0034 (not shipped yet) gains one additive, integer-only table, `metal_products`:
the product details of a metal commodity (metal, form, fineness in parts per million, unit,
fine and gross weight per piece scaled by 10^6, and how it is valued). Spot commodities,
storage locations and lots need no new table (goal Q&A rows P1, P6). The Rust schema test
and a new TS schema test pin the result. No product code changes.

## Dependencies

- none inside this goal.
- **External (phase 3):** `investments-retirement` task `01-schema` must be committed first,
  because both tasks edit `src-tauri/migrations/0034_investments.sql` and
  `src-tauri/src/db.rs` (goal.md, Cross-goal dependencies). Start from phase 3's finished
  text (sections 1-8) and append after it.

```yaml
# --- task ownership contract ---
writes:
  - src-tauri/migrations/0034_investments.sql   # append section 9; extend the header comment by one paragraph
  - src-tauri/src/db.rs                          # EXPECTED_TABLES (+1 name, sorted) and one new test in the tests module
  - tests/core/metals-schema.test.ts             # new
reads:
  - docs/investments/phase-4-goal/goal.md        # Q&A rows 1, 8, P1-P3, P5, P10
  - src-tauri/migrations/0034_investments.sql    # sections 1-8 (phases 1 and 3), comment style
  - src-tauri/src/db.rs                          # MIGRATIONS, EXPECTED_TABLES, test helpers (fresh book, inspect, table_names, index_names)
  - tests/support/test-db.ts                     # openTestDb({ upToVersion }), applyRemainingMigrations
  - tests/core/investment-repositories.test.ts   # TS test style on the 0034 tables
  - tests/core/retirement-schema.test.ts         # phase 3's schema test (style; must stay green)
  - .claude/rules/rust-backend.md
  - .claude/rules/tests.md
depends_on: []
depends_on_external: ["investments-retirement/01-schema"]
owner: implementer
rewrite_semantics: targeted-insertion   # 0034 and db.rs: append/insert only; the new test file whole-file
eval_depth: full   # contract task: tasks 02-05 build on the table name, columns and CHECK lists
```

## Requirements (exhaustive — the evaluator verifies every item)

### Migration text (append after phase 3's section 8; sections 1-8 unchanged byte for byte)
- [ ] The header comment gains one paragraph saying the migration also holds precious-metal
      product details (phase 4), still additive and integer-only, with weights in the unit
      the user typed. No other existing line changes.
- [ ] **Section 9 `metal_products`**, in the file's section-banner style:
      ```sql
      CREATE TABLE metal_products (
          commodity_id INTEGER PRIMARY KEY REFERENCES commodities (id) ON DELETE CASCADE,
          metal TEXT NOT NULL CHECK (metal IN ('gold', 'silver', 'platinum', 'palladium')),
          form TEXT NOT NULL CHECK (form IN ('coin', 'bar', 'round', 'other')),
          fineness_ppm INTEGER NOT NULL CHECK (fineness_ppm BETWEEN 1 AND 1000000),
          weight_unit TEXT NOT NULL CHECK (weight_unit IN ('troy_oz', 'gram')),
          fine_weight INTEGER NOT NULL CHECK (fine_weight > 0),
          gross_weight INTEGER CHECK (gross_weight IS NULL OR gross_weight >= fine_weight),
          value_by TEXT NOT NULL DEFAULT 'melt' CHECK (value_by IN ('melt', 'price')),
          series TEXT CHECK (series IS NULL OR length(series) BETWEEN 1 AND 100),
          mint TEXT CHECK (mint IS NULL OR length(mint) BETWEEN 1 AND 100),
          country TEXT CHECK (country IS NULL OR length(country) BETWEEN 1 AND 100),
          year INTEGER CHECK (year IS NULL OR year BETWEEN 1000 AND 9999)
      );
      CREATE INDEX idx_metal_products_metal ON metal_products (metal);
      ```
- [ ] Comments in section 9 say: a row exists only for a metal **product** (coin, bar,
      round), never for a per-metal spot commodity (kind `metal`, symbol XAU/XAG/XPT/XPD,
      priced per troy ounce); `fineness_ppm` is parts per million (0.9999 → 999900);
      `fine_weight` and `gross_weight` are per piece, in `weight_unit`, scaled by 1,000,000
      (micro-ounces or micrograms), stored as typed and never converted (1 troy oz =
      31.1034768 g exactly, applied only in calculations); quantity on splits and lots is
      pieces at the commodity's `quantity_scale`; `value_by = 'price'` values the product
      by its own prices instead of melt; the collectible flag stays on `commodities`.
- [ ] No REAL/FLOAT/DOUBLE/NUMERIC column, no trigger, no view, no change to an existing
      table, no `ALTER TABLE`, no new migration file; `MIGRATIONS` in `db.rs` unchanged
      (still `(34, …0034_investments.sql)`), `LATEST_VERSION` still 34.

### Rust (`src-tauri/src/db.rs`, tests module only)
- [ ] `EXPECTED_TABLES` gains `"metal_products"` in sorted position (after `"lots"`); its
      doc comment still says 0001-0034.
- [ ] One new `#[test]` on a fresh temp book: `metal_products` exists, empty; index
      `idx_metal_products_metal` exists; inserting a row for an invented commodity with
      `metal = 'copper'` fails, with `fineness_ppm = 1000001` fails, with
      `gross_weight` below `fine_weight` fails, and a valid row reads back `value_by = 'melt'`.

### TypeScript (`tests/core/metals-schema.test.ts`, new)
- [ ] On `openTestDb()`: the table and index exist; column list and order are exactly the
      eight above (`PRAGMA table_info`); defaults: `value_by` is `'melt'`, `gross_weight` NULL.
- [ ] CHECKs reject: unknown `metal`, unknown `form`, `fineness_ppm` 0 and 1000001, unknown
      `weight_unit`, `fine_weight` 0, `gross_weight` < `fine_weight`, unknown `value_by`.
      Accept: `fineness_ppm` 1 and 1000000, `gross_weight` equal to `fine_weight`.
- [ ] FKs (`PRAGMA foreign_keys = ON`, as the adapter runs): a row for a missing commodity
      is refused; deleting the commodity deletes its row; a second row for the same
      commodity is refused (primary key). Values invented ("Sample Gold Coin 1 oz",
      fine weight 1000000).
- [ ] Upgrade path: `openTestDb({ upToVersion: 33 })` with one invented account and
      transaction, then `applyRemainingMigrations()`: old rows unchanged, `metal_products`
      exists, and phase 3's tables and 38 seed rows are still there.

## Acceptance Criteria

1. Schema as specified — verification: unit test
   (`npx vitest run tests/core/metals-schema.test.ts`).
2. Rust schema tests (old and new) pass; clippy clean — verification:
   `cargo test --manifest-path src-tauri/Cargo.toml db::` and
   `cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings`.
3. No floating-point column type in code lines of the migration — verification: command
   output `grep -vE '^\s*--' src-tauri/migrations/0034_investments.sql | grep -niE '\b(REAL|FLOAT|DOUBLE|NUMERIC)\b'`
   prints nothing (exit 1); true negative and true positive recorded in
   `docs/investments/phase-4-goal/criteria-evidence.md`.
4. Sections 1-8 unchanged (only additions, the header paragraph included) — verification:
   command output `git diff --numstat HEAD~1 HEAD -- src-tauri/migrations/0034_investments.sql | cut -f2`
   on the task commit prints `0` (deleted-line count); recorded in criteria-evidence.md.
5. Phase 3's schema test and the phase 1 schema tests still pass — verification:
   `npx vitest run tests/core/retirement-schema.test.ts tests/core/investment-repositories.test.ts tests/core/schema.test.ts`.
6. Existing suites unchanged and green — verification: `npm test`, `cargo test`
   (rung 3 via `terminal`).

## Files to Read

- see `reads` above.

## Files to Create / Change

- Exactly the `writes` list above.

## Constraints

- Must: integers only; invented values in tests (CLAUDE.md rule 6).
- Must NOT: add a migration file, touch sections 1-8 or phase 3's seed rows, any `src/`
  file, or any phase 2 file.

## Verification

- Targeted: `npx vitest run tests/core/metals-schema.test.ts tests/core/retirement-schema.test.ts tests/core/schema.test.ts`;
  `cargo test --manifest-path src-tauri/Cargo.toml db::`
- Full (rung 3 via `terminal`): `npm test`, `cargo test`, `cargo clippy -- -D warnings`.
