# Task 04: Retirement screens

## Objective

The Investments group gains a **Retirement** page: retirement and HSA accounts with their
values, contribution progress for a chosen tax year with warnings, withdrawals by type,
untagged money in and out to mark, totals by tax treatment and a clearly labelled
after-tax estimate. Dialogs record or mark contributions, withdrawals and rollovers. A new
**Retirement** settings section edits the contribution-limits table, the assumed tax rate,
the birth year used for catch-up and the HSA coverage per year. The Add brokerage dialog
shows plan types by their proper names.

## Dependencies

- `03-core-operations` (all retirement exports through `../../core`)

```yaml
# --- task ownership contract ---
writes:
  - src/modules/investments/RetirementPage.tsx           # new
  - src/modules/investments/ContributionDialog.tsx       # new: record or mark a contribution
  - src/modules/investments/WithdrawalDialog.tsx         # new: record or mark a withdrawal; rollover mode
  - src/modules/investments/RetirementSettingsCard.tsx   # new: settings section
  - src/modules/investments/retirement-labels.ts         # new: labels and small pure helpers (no components)
  - src/modules/investments/index.tsx                    # add page investments-retirement and settings section settings-retirement
  - src/modules/investments/AddBrokerageDialog.tsx       # plan-type labels, HSA note, tax treatment line
  - src/styles/pages/retirement.css                      # new
  - src/App.css                                          # one @import line after investments.css
  - tests/investments-retirement.test.tsx                # new
  - tests/modules/shell-registry.test.tsx                # pinned page ids gain investments-retirement
reads:
  - docs/investments/phase-3-goal/goal.md
  - src/core/retirement.ts                    # task 03
  - src/core/retirement-types.ts              # task 02
  - src/core/retirement-settings.ts           # task 02
  - src/modules/README.md                     # module rules, ESLint isolation, one-component-per-file
  - src/modules/types.ts                      # ModulePageProps, ModuleSlotProps
  - src/modules/investments/data.ts           # listBrokerages, listHoldings, errorText, KIND_LABELS (read-only)
  - src/modules/investments/decimal.ts        # parseScaled, formatScaled (read-only)
  - src/modules/investments/ActivityDialog.tsx  # dialog pattern, cents parsing via parseScaled(text, 100)
  - src/modules/investments/AddBrokerageDialog.tsx
  - src/components/index.ts                   # Card, StatCard, Dialog, Field, Select, TextInput, DateInput, Money, DataTable, Button
  - tests/investments-dialogs.test.tsx        # component-test pattern for this module
  - tests/modules/shell-registry.test.tsx
  - .claude/rules/typescript-ui.md
  - .claude/rules/tests.md
depends_on: ["03-core-operations"]
depends_on_external: []
owner: implementer
rewrite_semantics: whole-file          # new files; index.tsx, AddBrokerageDialog.tsx, App.css, shell-registry test: targeted-insertion
eval_depth: light   # no later task builds on these screens as an interface
```

Phase 2 fence: this task must not write `PortfolioPage.tsx`, `PortfolioCard.tsx`,
`SecuritiesPage.tsx`, `InvestmentsSettingsCard.tsx`, `LivePricesSettings.tsx`,
`live-prices.ts`, `data.ts`, `decimal.ts` or `src/styles/pages/investments.css`.

## Requirements (exhaustive — the evaluator verifies every item)

### Labels (`retirement-labels.ts`)
- [ ] Plan types: 401(k), 403(b), 457(b), Roth 401(k), Traditional IRA, Roth IRA, SEP IRA,
      SIMPLE IRA, HSA. Contribution kinds: Paycheck deferral, Personal contribution,
      Employer contribution, Rollover in. Distribution kinds: Qualified withdrawal, Early
      withdrawal, Rollover out, Required minimum distribution. Each of the 13 limit kinds
      gets a plain name (e.g. "401(k)/403(b) deferrals", "Catch-up, age 50+",
      "Catch-up, ages 60-63", "HSA, family coverage", "Total additions (415(c))").
      Tax treatments reuse Taxable / Tax-deferred / Tax-free.

### Retirement page (`investments-retirement`, label **Retirement**, `PiggyBank` icon, after Securities and prices)
- [ ] Empty state when no account has a plan type: "No retirement accounts yet." with
      **Add retirement account** (opens Add brokerage with kind Retirement preselected).
- [ ] **Tax year** select (years with tags, limit rows, plus the current year; default the
      current local year). Changing it reloads everything below.
- [ ] **Accounts** table: name, plan type, tax treatment, value (`Money`), and
      "N holdings have no price" when any; totals row.
- [ ] **Contributions for {year}**: one row per progress group: label, contributed, limit
      (with "includes catch-up" when applied, or "Catch-up if 50 or older: $X" when birth
      year is unset), remaining, a progress bar (`role="progressbar"`, `aria-valuenow` in
      whole percent, capped at 100 visually), and the status: Under / At limit / **Over
      limit** (warning tone) / "No limit entered" with a link to Settings → Retirement. Group
      `message` and `tagWarnings` show as notes. A footer line: "Limits come from your
      Retirement settings. fin-app keeps records; it does not give tax advice."
- [ ] Contribution list for the year (date, account, kind, tax year, amount) with **Edit**
      (kind, tax year) and **Unmark** per row.
- [ ] **Withdrawals in {year}**: per account and kind totals, rows with Edit/Unmark.
- [ ] **Not marked yet**: per retirement account, `untaggedActivity` rows (date, memo,
      amount in/out) with **Mark as contribution** / **Mark as withdrawal** (opens the
      dialog in mark mode for that transaction). Hidden when there are none.
- [ ] Buttons **Record contribution**, **Record withdrawal**, **Rollover**.
- [ ] **By tax treatment** (`StatCard`s): Taxable, Tax-deferred, Tax-free, Total, with
      account counts and an unpriced-holdings note.
- [ ] **After-tax estimate**: when a rate is set, "Estimate at {formatBp(rate)} assumed tax
      on tax-deferred money" with tax-deferred before/after and the estimated total, plus
      "Taxable accounts are shown before any tax on gains. This is an estimate, not tax
      advice."; when no rate is set: "Enter an assumed tax rate in Settings → Retirement to
      see an estimate." The word **Estimate** is in the section heading.
- [ ] Every save shows the returned `warnings` (deadline, over-limit, low cash) as an
      inline warning after the dialog closes, and still saves.

### Dialogs
- [ ] `ContributionDialog`, **record** mode: account (plan-type accounts), kind (only
      `allowedContributionKinds` minus Rollover in), date (`DateInput`), amount (cents via
      `parseScaled(text, 100)`), from account (required except Employer contribution, where
      it says "Employer Contributions income account" by default), tax year (select: the
      date's year, plus the year before for Personal and Employer; default the date's year,
      but the year before for a Personal contribution dated on or before
      `contributionDeadline(year − 1)`), memo. **Mark** mode: transaction shown read-only
      (date, memo, amount), kind (Rollover in allowed), tax year. **Edit** mode: kind and
      tax year of an existing tag. Calls `recordContribution` / `tagContribution` /
      `updateContributionTag`; core errors show in the form (`role="alert"`).
- [ ] `WithdrawalDialog`, record mode: account, type (Qualified, Early, Required minimum
      distribution), date, gross amount, to account, tax withheld (optional) and the
      account it goes to (required when withheld > 0), memo → `recordDistribution`. Mark and
      Edit modes as above (Rollover out allowed in mark mode). **Rollover** mode: from and to
      accounts (plan-type accounts; the to list shows only allowed partners), date, Cash or
      Shares; Cash takes an amount; Shares takes a holding of the from account, a quantity
      (`parseScaled` at the commodity's `quantity_scale`) → `recordRollover`. A line says
      "A rollover is not income and does not count toward a limit."
- [ ] `AddBrokerageDialog`: retirement types use the plan-type labels; `hsa` is not offered
      as a retirement type (kind **HSA** covers it; the core still accepts both); a line
      under the selects shows the tax treatment the account will get (Taxable /
      Tax-deferred / Tax-free); the page can open it with kind Retirement preselected.

### Settings → Retirement (`settings-retirement`, its own section after Investments)
- [ ] Renders with `repos` undefined (no book) as a disabled note, like the other sections.
- [ ] **Contribution limits**: year select (`contributionLimits.years()`), a table of the
      13 kinds (label, amount editable via `parseScaled(text, 100)`, source shown as the
      plain URL text — not a link — for seeded rows, "Edited" for `edited` rows),
      **Save** per row (`contributionLimits.set`), **Remove** per row, **Add year** (copies
      the latest year into a new year typed by the user via `copyYear`, then the user edits
      it). A note: "Seeded from IRS figures for 2025-2027. Check irs.gov each fall and edit
      the new year's values."
- [ ] **Assumed tax rate** (percent text → `parsePercentToBp`; blank clears), **Birth year**
      (optional, used only for catch-up), **HSA coverage** for the selected year (Self-only /
      Family / Not set) → `saveRetirementSettings`. Invalid input shows the core message.

### General
- [ ] All data access through `../../core`; no SQL, no `invoke`; one component per file;
      ESLint module isolation green. Styles only in `src/styles/pages/retirement.css`
      (existing tokens), imported from `src/App.css`.
- [ ] No limit amount is hard-coded anywhere in the module (they all come from the table).

## Acceptance Criteria

1. Page with a mocked or real in-memory book (`openTestDb`, invented accounts and amounts):
   the accounts table, a progress row over its limit showing **Over limit**, a
   `no_limit` row with the settings link, the untagged list, the tax-treatment cards and
   the estimate with its labels render; with no rate the estimate prompt shows; with no
   retirement accounts the empty state shows — verification: component test
   (`npx vitest run tests/investments-retirement.test.tsx`).
2. Dialogs: recording a personal IRA contribution in January defaults the tax year to the
   prior year and saves; employer kind needs no from account; marking an untagged paycheck
   as a deferral calls `tagContribution`; a withdrawal with withholding but no withholding
   account shows the core error; a rollover to a Roth from a traditional account is not
   offered; an over-limit save closes the dialog and shows the warning — verification:
   component test.
3. Settings: editing a limit persists and the page's progress uses the new value; Add year
   copies rows; the tax rate `"22.5"` saves 2250 bp and `"22.125"` shows the error; birth
   year and HSA coverage persist — verification: component test.
4. Module registry: the page and settings section are listed; shell-registry and module
   tests green — verification: `npx vitest run tests/modules`.
5. Existing investments UI tests unchanged and green; full suite, lint, typecheck green —
   verification: `npm test`, `npm run lint`, `npm run typecheck`.
6. One browser check of the Retirement page and Settings → Retirement in a dev build (at
   most 6 screenshots) — verification: screenshot, in this task's evaluation only if the
   evaluator's browser can reach a dev server; otherwise the component tests stand as the
   screen evidence and the user looks at the screens in a dev build.
7. No limit amount hard-coded — verification: command output of the grep in task 03
   AC8 (`criteria-evidence.md`) over `src/core src/modules` prints nothing (exit 1).

## Files to Read

- see `reads` above.

## Files to Create / Change

- Exactly the `writes` list above.

## Constraints

- Must: invented names and amounts in tests (CLAUDE.md rule 6); `Money`/`formatScaled` for
  display; follow existing Card, Field, Dialog and DataTable patterns; plain sentences.
- Must NOT: change core, Rust, schema, any phase 2 file (fence above), or add packages.

## Verification

- Targeted: `npx vitest run tests/investments-retirement.test.tsx tests/investments-dialogs.test.tsx tests/modules`
- Full (rung 3 via `terminal`): `npm test`, `npm run lint`, `npm run typecheck`.
