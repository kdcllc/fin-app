# Task 02: Retirement core contract (types, repositories, book setting)

## Objective

`src/core` gains the frozen types and data access for phase 3: the contribution, distribution
and limit kinds; a `contributionLimits` repository over the user-editable limits table; a
`retirementTags` repository that tags transactions and reads each tag's amount as the net of
the transaction's splits on the account and its sub-accounts; and the per-book `retirement`
setting (assumed tax rate in basis points, birth year, HSA coverage by year) with an exact
percent parser. Both repositories are members of `Repositories`, and every public name is
exported from the barrel. Operations and views come in task 03.

## Dependencies

- `01-schema` (tables, CHECK lists and seeds)
- **External (phase 2):** `investments-live-prices` task `02-core-refresh` must be committed
  first, because both tasks edit `src/core/index.ts` (goal.md, Cross-goal dependencies).

```yaml
# --- task ownership contract ---
writes:
  - src/core/retirement-types.ts                    # new: kinds, lists, row types, settings type
  - src/core/repositories/contribution-limits.ts    # new
  - src/core/repositories/retirement-tags.ts        # new
  - src/core/retirement-settings.ts                 # new: load/save book setting, parsePercentToBp, formatBp
  - src/core/index.ts                               # Repositories members, wiring in createRepositories, barrel exports (targeted-insertion)
  - tests/core/retirement-repositories.test.ts      # new
reads:
  - docs/investments/phase-3-goal/goal.md           # Q&A rows 1, 6, P2-P4, P9-P10
  - src-tauri/migrations/0034_investments.sql       # sections 6-8 (task 01)
  - src/core/investment-types.ts                    # RetirementType, InvestmentAccount, list-constant style
  - src/core/repositories/investment-accounts.ts    # repo style, ValidationError messages
  - src/core/repositories/lots.ts                   # repo style, db.transaction for check-then-insert
  - src/core/repositories/book-settings.ts          # get/set of a JSON key
  - src/core/repositories/ledger.ts                 # transactions/splits/accounts columns, sumSplitsByAccount
  - src/core/errors.ts                              # ValidationError, ForeignKeyViolationError, mapSqliteError
  - src/core/db.ts                                  # Database, transaction()
  - src/core/index.ts                               # name-collision rules, existing export blocks
  - tests/core/investment-repositories.test.ts      # test style
  - tests/support/test-db.ts
  - .claude/rules/typescript-ui.md
  - .claude/rules/tests.md
depends_on: ["01-schema"]
depends_on_external: ["investments-live-prices/02-core-refresh"]
owner: implementer
rewrite_semantics: whole-file          # new files; src/core/index.ts: targeted-insertion
eval_depth: full   # contract task: task 03 (operations), 04 (UI) and 05 (flow test) consume these exports
```

## Requirements (exhaustive — the evaluator verifies every item)

### `src/core/retirement-types.ts` (types and constants only)
- [ ] `ContributionKind = "employee_deferral" | "personal" | "employer" | "rollover_in"` and
      `CONTRIBUTION_KINDS`; `DistributionKind = "qualified" | "early" | "rollover" | "rmd"` and
      `DISTRIBUTION_KINDS`; `LimitKind` with the 13 values of the migration CHECK, in that
      order, and `LIMIT_KINDS`. The lists equal the SQL CHECK lists (a test reads the
      migration text and compares).
- [ ] `ContributionLimit { id; tax_year; limit_kind: LimitKind; amount_cents; source_url: string | null; edited: boolean }`
      (the repo maps the 0/1 column to a boolean).
- [ ] `RetirementTag<K> { id; transaction_id; account_id; kind: K; tax_year }`,
      `RetirementContribution = RetirementTag<ContributionKind>`,
      `RetirementDistribution = RetirementTag<DistributionKind>`, and
      `TaggedAmount<K> = RetirementTag<K> & { date: string; memo: string | null; amount_cents: number }`
      where `amount_cents` is positive money **in** (contribution) or **out** (distribution).
- [ ] `TransactionTags { contributions: RetirementContribution[]; distributions: RetirementDistribution[] }`.
- [ ] `UntaggedActivity { transaction_id; date; memo: string | null; net_cents: number }`
      (`net_cents` > 0 money in, < 0 money out).
- [ ] `HsaCoverage = "self" | "family"`; `RetirementSettings { assumedTaxRateBp: number | null;
      birthYear: number | null; hsaCoverage: Record<string, HsaCoverage> }` (keys are
      four-digit tax years); `DEFAULT_RETIREMENT_SETTINGS` (all null / `{}`).
- [ ] No name collides with an existing barrel export (the name-collision test stays green).

### `src/core/repositories/contribution-limits.ts`
- [ ] `ContributionLimitsRepo`:
      `list(taxYear?: number): Promise<ContributionLimit[]>` (ordered by tax_year, then the
      `LIMIT_KINDS` order); `years(): Promise<number[]>` ascending;
      `get(taxYear, kind): Promise<ContributionLimit | null>`;
      `set(taxYear, kind, amountCents): Promise<ContributionLimit>` — upsert, sets `edited = 1`,
      keeps an existing `source_url`, new rows get `source_url` null;
      `remove(taxYear, kind): Promise<boolean>`;
      `copyYear(fromYear, toYear): Promise<number>` — copies every row of `fromYear` to
      `toYear` with `edited = 1` and `source_url` null, in one `db.transaction`; refuses
      (`ValidationError`) when `toYear` already has rows or `fromYear` has none; returns the count.
- [ ] Validation before SQL: tax year a safe integer 2000-2100; kind in `LIMIT_KINDS`;
      `amountCents` a safe integer ≥ 0 (plain-English `ValidationError` messages).

### `src/core/repositories/retirement-tags.ts`
- [ ] `RetirementTagsRepo`:
      - `addContribution({ transaction_id, account_id, kind, tax_year })` and
        `addDistribution(...)`: validate kind and tax year; refuse with `ValidationError`
        ("This transaction is already marked for this account.") when **either** table has
        a tag for the same `(transaction_id, account_id)`; check and insert in one
        `db.transaction`; return the stored row. FK failures surface through
        `mapSqliteError` as today.
      - `updateContribution(id, { kind?, tax_year? })`, `updateDistribution(...)`; `null`
        for an unknown id.
      - `removeContribution(id)`, `removeDistribution(id)` → boolean.
      - `listContributions({ accountId?, taxYear? })` and `listDistributions(...)` →
        `TaggedAmount[]` ordered by date then transaction id; `amount_cents` computed in SQL
        as the sum of the transaction's `splits.amount_cents` on the account and all its
        descendants (recursive CTE over `accounts.parent_id`), negated for distributions;
        a tag whose sum is 0 or of the wrong sign is still returned with that value (task 03
        reports it).
      - `getForTransaction(transactionId): Promise<TransactionTags>`.
      - `reattach(transactionId, tags: TransactionTags): Promise<void>`: inserts copies of
        the given tags (same account, kind, tax year) on `transactionId`, skipping any whose
        `(transaction_id, account_id)` already exists. Used by task 03 when an investment
        edit saves the transaction under a new id.
      - `netIntoAccount(transactionId, accountId): Promise<number>` — the same subtree sum.
      - `listUntagged(accountId, { from, to, excludeAccountIds }): Promise<UntaggedActivity[]>`
        — transactions dated `from..to` (inclusive ISO dates) whose subtree sum is not 0,
        that carry no tag for this account in either table, and that have no split on any
        account in `excludeAccountIds`; ordered by date then id.
- [ ] Every query uses bound parameters; `excludeAccountIds` is expanded to `?` placeholders
      (empty list allowed).

### `src/core/retirement-settings.ts`
- [ ] Key `"retirement"` in `repos.bookSettings`, stored as
      `{ version: 1, assumedTaxRateBp, birthYear, hsaCoverage }`.
      `loadRetirementSettings(repos): Promise<RetirementSettings>` — missing, malformed or
      wrong-version reads as `DEFAULT_RETIREMENT_SETTINGS`; an invalid field reads as its
      default while valid fields are kept. `saveRetirementSettings(repos, value)` validates
      (`assumedTaxRateBp` integer 0-10,000 or null; `birthYear` integer 1900-2100 or null;
      coverage keys `^\d{4}$` with values `self`/`family`) and throws `ValidationError`
      otherwise. No other `book_settings` key is read or written.
- [ ] `parsePercentToBp(text): number` — accepts `"22"`, `"22.5"`, `"22.25"`, `"0"`,
      `"100"` and surrounding spaces and an optional trailing `%`; refuses more than two
      decimals, a sign, exponent, empty text, or a value over 100 (`ValidationError`). Pure
      string/BigInt or integer-digit arithmetic; no `Number()`/`parseFloat` of the decimal
      text. `formatBp(bp): string` gives `"22.5%"`-style text (no trailing zeros).

### `src/core/index.ts` (targeted-insertion; rebase on phase 2's version first)
- [ ] `Repositories` gains `contributionLimits: ContributionLimitsRepo` and
      `retirementTags: RetirementTagsRepo`, wired in `createRepositories` (also inside
      `withTransaction`, which re-wires).
- [ ] Barrel exports every public type, constant and function of the four new files, in
      their own export block near the investment exports, without touching phase 2's lines.

### Tests `tests/core/retirement-repositories.test.ts` (invented values only)
- [ ] Limits: list/years/get on seeds; set on a seed keeps its URL and sets `edited`; set on
      a new invented year (2031) has null URL; remove; copyYear 2027 → 2031 copies 12 rows,
      refuses a second copy and an empty source year; validation errors.
- [ ] Tags on a real book (`openTestDb`) with invented accounts ("Sample 401k" retirement
      `401k`, "Sample HSA" kind `hsa`, a checking account, an income account): a paycheck
      transaction with splits income −500000, checking +380000, Sample 401k Cash +120000 →
      `addContribution` then `listContributions` gives `amount_cents` 120000; a holding
      split in the account's subtree is included in the sum; a distribution's amount is
      positive; duplicate across tables refused; update/remove; a ledger edit through
      `updateTransaction` that keeps the id keeps the tag and changes the amount; deleting
      the transaction removes the tag; `reattach` copies tags to another transaction and
      skips existing ones; `listUntagged` finds the untagged transaction, skips tagged
      ones and those touching an excluded account, honours the date range.
- [ ] Settings: round trip; malformed JSON/wrong version → defaults; one bad field →
      that field default; save refuses each invalid field; other keys untouched.
- [ ] `parsePercentToBp`: `"22"` → 2200, `"22.5"` → 2250, `"22.25%"` → 2225, `" 7 "` → 700,
      `"100"` → 10000, `"0"` → 0; refused: `"22.125"`, `"-1"`, `"1e2"`, `""`, `"100.01"`,
      `"abc"`; `formatBp(2250)` → `"22.5%"`, `formatBp(2200)` → `"22%"`.
- [ ] The kind lists equal the CHECK lists parsed from `0034_investments.sql`.

## Acceptance Criteria

1. Repositories, settings and parser behave as specified — verification: unit test
   (`npx vitest run tests/core/retirement-repositories.test.ts`).
2. Barrel and name-collision tests green; `Repositories` has both members — verification:
   `npx vitest run tests/core` (includes the barrel/name tests) and `npm run typecheck`.
3. No float parsing in the settings file — verification: command output
   `grep -nE "parseFloat|toFixed|Math\.(round|floor|ceil|pow)" src/core/retirement-settings.ts`
   prints nothing (exit 1); true positive on a scratch file recorded in
   `docs/investments/phase-3-goal/criteria-evidence.md`, true negative recorded by the evaluator.
4. Only this task's lines change in `src/core/index.ts` — verification: command output
   `git diff HEAD~1 -- src/core/index.ts` (on the task commit) shows only added lines for
   the two members, two wiring lines and the new export block.
5. Full suite, lint, typecheck green — verification: `npm test`, `npm run lint`, `npm run typecheck`.

## Files to Read

- see `reads` above.

## Files to Create / Change

- Exactly the `writes` list above.

## Constraints

- Must: SQL only in the two repository files; integers only; invented values (rule 6);
  plain-English error messages.
- Must NOT: change `investments.ts`, `investment-types.ts`, existing repositories, any
  schema, UI, or any phase 2 file; add packages.

## Verification

- Targeted: `npx vitest run tests/core/retirement-repositories.test.ts tests/core/retirement-schema.test.ts`
- Full (rung 3 via `terminal`): `npm test`, `npm run lint`, `npm run typecheck`.
