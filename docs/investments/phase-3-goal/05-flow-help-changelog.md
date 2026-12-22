# Task 05: Retirement flow test, help topic and CHANGELOG

## Objective

One end-to-end flow test proves phase 3 on a real in-memory book; the Investments help
topic gains a **Retirement accounts** section and no longer lists retirement views as
missing; `src/core/README.md` documents the new files; the version becomes 0.34.0 with a new `## [0.34.0]` CHANGELOG section holding the phase 3 lines (phase 4 adds to it later).

## Dependencies

- `01-schema`, `02-core-contract`, `03-core-operations`, `04-ui-retirement`
- Phase 2 is merged: start from its finished help and CHANGELOG text and never undo a phase 2 line.

```yaml
# --- task ownership contract ---
writes:
  - tests/core/retirement-flow.test.ts       # new
  - src/help/topics/investments-topics.ts    # Retirement accounts section; "Not in this release" list (targeted-insertion)
  - tests/help/help-content.test.ts          # only if a pinned count or keyword list must change
  - tests/help/help-search.test.ts           # only if a pinned search result or count must change
  - tests/modules/page-slots.test.tsx       # amendment 2026-12-22: Settings tab pin gains "Retirement" (task 04 added settings-retirement)
  - CHANGELOG.md                             # new ## [0.34.0] section at the top only
  - src/core/README.md                       # Shape table rows for the new files (targeted-insertion)
  - package.json                             # version 0.34.0
  - package-lock.json                        # version 0.34.0 (top-level and packages[""])
  - src-tauri/Cargo.toml                     # version 0.34.0
  - src-tauri/Cargo.lock                     # fin-app package version 0.34.0
  - src-tauri/tauri.conf.json                # version 0.34.0
reads:
  - _memory/work/goals/investments-retirement/goal.md
  - src/core/retirement.ts                   # finished task 03 code: names, messages, rules
  - src/core/retirement-settings.ts
  - src/core/investments.ts                  # createBrokerageAccount, addHolding, recordBuy, recordSell, transferInKind, holdings
  - tests/core/investments-flow.test.ts      # flow-test pattern on openTestDb (book upgrade)
  - tests/support/test-db.ts
  - src/help/types.ts                        # HelpTopic body kinds
  - src/modules/investments/RetirementPage.tsx          # exact on-screen labels to cite
  - src/modules/investments/RetirementSettingsCard.tsx
  - src/modules/investments/ContributionDialog.tsx
  - src/modules/investments/WithdrawalDialog.tsx
  - .claude/rules/tests.md
depends_on: ["01-schema", "02-core-contract", "03-core-operations", "04-ui-retirement"]
depends_on_external: []
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: light   # tests and docs; nothing builds on them
```

## Requirements (exhaustive — the evaluator verifies every item)

- [ ] Flow test on `openTestDb({ upToVersion: 36 })` with an invented checking account and
      one invented transaction, then `applyRemainingMigrations()`; all names, amounts and
      dates invented (e.g. "Sample Bank", "Sample 401k", "Sample Roth IRA", "Sample HSA",
      ticker `ABCD`); birth year 1972 set through `saveRetirementSettings`; invented limits
      for tax year 2031 set through `contributionLimits.set` (`elective_deferral`,
      `elective_catch_up_50`, `ira`, `ira_catch_up_50`, `hsa_family`, `hsa_catch_up_55`,
      `annual_additions`):
      1. create a 401(k), a Roth IRA, a traditional IRA (tax-deferred) and an HSA (kind HSA);
      2. a paycheck entered with `postTransaction` (income, checking, 401(k) Cash splits) and
         marked with `tagContribution` as a 2031 deferral; a direct employer contribution;
      3. a Roth IRA personal contribution dated 2032-02-10 for tax year 2031 (no warning)
         and one dated 2032-04-20 for 2031 (deadline warning, still saved);
      4. an HSA contribution with coverage set to family for 2031;
      5. `contributionProgress(2031)`: hand-computed contributed, limits with the age-50
         catch-up (age 59), remaining and statuses; one group pushed over its limit is
         `over` and the contribution was still recorded;
      6. buy `ABCD` in the 401(k) and sell it at a gain: the gain posts to
         Income › Investments › Retirement Gains (phase 1 behaviour kept);
      7. an in-kind rollover of the remaining `ABCD` from the 401(k) to the traditional IRA:
         lots keep their open date and basis, no income account changes, both tags present,
         progress unchanged; the rollover edited with `replaceInvestmentTransaction` keeps
         both tags on the new id;
      8. a qualified withdrawal with withholding from the traditional IRA and an early one;
         `distributionSummary(2031)` totals by kind;
      9. `taxTreatmentTotals` and `afterTaxEstimate` at 2400 bp equal hand-computed BigInt
         values (prices entered with `prices.upsert`, source `manual`);
      10. deleting the paycheck transaction removes its tag and progress drops accordingly.
- [ ] Help topic "Investments": a **Retirement accounts** heading that explains, in the
      topic's voice and with the exact on-screen labels from the finished task 04 files:
      which accounts count (plan types, HSA); recording and marking contributions (paycheck
      deferral from a split paycheck in the register, personal contributions, employer
      contributions as income, tax year and the prior-year rule until the April deadline);
      withdrawals and their types; rollovers (not income, not counted); contribution
      progress (limits from Settings → Retirement, seeded from IRS figures for 2025-2027,
      catch-up from the birth year, HSA coverage, warnings never block, one person per book);
      tax treatment totals and the after-tax estimate (an estimate at your assumed rate);
      "fin-app keeps records; it does not give tax advice." Keywords add `retirement`,
      `401k`, `ira`, `roth`, `hsa`, `contribution limit`, `rollover`. The "Not in this
      release" list drops "Retirement views, such as contributions and required
      withdrawals." and adds "Required minimum distribution amounts and Roth conversions."
- [ ] (amendment 2026-12-22, ownership gap from task 04) `tests/modules/page-slots.test.tsx` ~L336-341: the pinned Settings tab labels become `.slice(-3)` → `["Business", "Investments", "Retirement"]`; nothing else in that file changes; `npx vitest run tests/modules` is green.
- [ ] Version 0.34.0 in the five version files (same edits as the 0.33.0 bump: only the version strings change).
- [ ] `src/core/README.md` Shape table (the Module | Role table near line 57) gains one row each, in the existing row style, for `retirement-types.ts`, `retirement-settings.ts`, `retirement.ts`, `repositories/contribution-limits.ts` (`ContributionLimitsRepo`, `repos.contributionLimits`) and `repositories/retirement-tags.ts` (`RetirementTagsRepo`, `repos.retirementTags`).
- [ ] CHANGELOG: a new `## [0.34.0] - 2026-12-22` section directly above `## [0.33.0]`, in the same format as 0.33.0 (`### What's new`, then `### Upgrade note`): a new **Retirement accounts** bullet (record and mark contributions with a
      tax year, employer contributions, withdrawals by type, rollovers in cash or shares),
      a **Contribution limits** bullet (editable in **Settings → Retirement**, seeded from
      IRS figures for 2025-2027, progress warns and never blocks), a **Tax treatment and
      after-tax estimate** bullet; the help bullet mentions retirement accounts; the
      upgrade note says this version upgrades the book (contribution limits and retirement records), so every computer that shares a book needs 0.34.0.
      Bold UI names, plain sentences, same voice as the section. No other section changes.

## Acceptance Criteria

1. The flow test passes with hand-computed values for every step — verification:
   `npx vitest run tests/core/retirement-flow.test.ts`.
2. Help content tests green and the topic renders the new heading — verification:
   `npx vitest run tests/help`.
3. The old "not in this release" line is gone — verification: command output
   `grep -c "Retirement views" src/help/topics/investments-topics.ts` prints 0 (true
   positive: prints 1 before this task, recorded in `criteria-evidence.md`).
4. CHANGELOG only gains the new section — verification: command output
   `git diff --numstat 96ec718 -- CHANGELOG.md | cut -f2` prints 0 (no deleted lines) and
   `rg -n '^## \[0\.34\.0\] - [0-9]{4}-[0-9]{2}-[0-9]{2}$' CHANGELOG.md` prints exactly one line
   above the `## [0.33.0]` line. Version files: `rg -c '"version": "0.34.0"' package.json src-tauri/tauri.conf.json` prints 1 each.
5. Full suite, lint, typecheck and Rust suite green — verification: `npm test`,
   `npm run lint`, `npm run typecheck`, `cargo test --manifest-path src-tauri/Cargo.toml`.

## Files to Read

- see `reads` above.

## Files to Create / Change

- Exactly the `writes` list above.

## Constraints

- Must: invented values only (CLAUDE.md rule 6); describe behaviour exactly as built (read
  the finished task 02-04 code, not this plan, for labels, messages and numbers); keep
  phase 2's help and CHANGELOG lines intact.
- Must NOT: change product code, any version string beyond the 0.33.0 → 0.34.0 bump, or any other CHANGELOG section; promise tax or
  investment advice.

## Verification

- Targeted: `npx vitest run tests/core/retirement-flow.test.ts tests/help`
- Full (rung 3 via `terminal`): `npm test`, `npm run lint`, `npm run typecheck`, `cargo test`.
