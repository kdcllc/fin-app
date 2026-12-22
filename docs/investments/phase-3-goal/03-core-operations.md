# Task 03: Retirement operations and views (core)

## Objective

A new `src/core/retirement.ts` records and tags contributions and distributions with a tax
year, records cash and in-kind rollovers, computes contribution progress per tax year
against the user-editable limits (warn, never block), lists retirement accounts with their
values, totals every investment account by tax treatment, and computes a labelled after-tax
estimate at the user's assumed rate. Investment edits that save a transaction under a new
id keep its retirement tags. Every money product or ratio runs in BigInt.

## Dependencies

- `02-core-contract` (types, `contributionLimits`, `retirementTags`, settings, barrel)

```yaml
# --- task ownership contract ---
writes:
  - src/core/retirement.ts                 # new
  - src/core/investments.ts                # targeted: replaceInvestmentTransaction (and its transfer path) re-attach tags to the new id
  - src/core/index.ts                      # barrel exports for retirement.ts (targeted-insertion; ordered after task 02)
  - tests/core/retirement.test.ts          # new
reads:
  - _memory/work/goals/investments-retirement/goal.md  # Q&A rows 1-12, P1-P14
  - src/core/retirement-types.ts           # task 02
  - src/core/retirement-settings.ts        # task 02: loadRetirementSettings
  - src/core/repositories/contribution-limits.ts   # task 02
  - src/core/repositories/retirement-tags.ts       # task 02
  - src/core/investments.ts                # createBrokerageAccount, addHolding, transferInKind, holdings, BROKERAGE_CASH_NAME, INVESTMENT_INCOME_PATHS, INVESTMENT_FEES_PATH, replaceInvestmentTransaction/replaceTransfer
  - src/core/investment-types.ts           # InvestmentAccount, RetirementType, InvestmentTaxTreatment
  - src/core/ledger.ts                     # postTransaction, validation rules
  - src/core/repositories/ledger.ts        # listAccounts, getAccount, getSystemAccount, insertAccount, getTransaction, sumSplitsByAccount
  - src/core/money-math.ts                 # divRoundHalfAway
  - tests/core/investments-operations.test.ts   # operation test style
  - tests/core/investments-edit.test.ts         # replace tests that must stay green
  - tests/support/test-db.ts
  - .claude/rules/typescript-ui.md
  - .claude/rules/tests.md
depends_on: ["02-core-contract"]
depends_on_external: []
owner: implementer
rewrite_semantics: whole-file          # retirement.ts and the test: new; investments.ts and index.ts: targeted-insertion
eval_depth: full   # task 04 (UI) and task 05 (flow test) consume these exports; touches phase 1's replace path
```

## Requirements (exhaustive — the evaluator verifies every item)

### Accounts and rules (pure where possible)
- [ ] `planTypeOf(details: InvestmentAccount): RetirementType | null` — `retirement_type`,
      or `"hsa"` when `kind === "hsa"` and `retirement_type` is null, else null (Q&A row 1).
- [ ] `allowedContributionKinds(planType)` exactly per Q&A row P6.
- [ ] `contributionDeadline(taxYear): string` — April 15 of `taxYear + 1`, moved to the
      following Monday when it is a Saturday or Sunday (pure date math, no time zone).
- [ ] `checkTaxYear(kind, date, taxYear): string[]` — returns warnings or throws
      `ValidationError` per Q&A row P5: `employee_deferral` and `rollover_in` need
      `taxYear === year(date)`; `personal` and `employer` accept `year(date)` or
      `year(date) − 1`; a prior-year `personal` dated after `contributionDeadline(taxYear)`
      returns the warning "This is after the usual deadline for {taxYear} ({Month D, YYYY}).
      Keep it only if your deadline was extended."; any other year throws.

### Recording and tagging (each one database transaction; returns `{ transaction, warnings }`)
- [ ] Shared checks: the account is an investment account with a plan type; its `Cash` child
      (`BROKERAGE_CASH_NAME`, non-placeholder, no commodity) exists; amounts are safe
      integers > 0; other accounts exist, are not placeholders, are not holding accounts and
      are not inside the retirement account's subtree.
- [ ] `recordContribution(repos, { accountId, kind, taxYear, date, amountCents, fromAccountId?, memo?, payeeId? })`:
      kind must be allowed for the plan type and not `rollover_in` (rollovers use
      `recordRollover`); `fromAccountId` is required except for `employer`, which defaults
      to Income › Investments › **Employer Contributions** (created on first use under the
      income root, like phase 1's income accounts). Posts `from −amount`, `Cash +amount`,
      memo default "Contribution to {account}" / "Employer contribution to {account}", then
      tags it. `warnings` = `checkTaxYear` warnings + over-limit warnings for that tax year
      (from `contributionProgress`); an over-limit contribution is still recorded (row 7).
- [ ] `tagContribution(repos, { transactionId, accountId, kind, taxYear })`: the
      transaction's net into the account's subtree must be > 0 ("This transaction doesn't
      add money to {account}."); kind allowed (`rollover_in` allowed here, for a rollover
      the user entered by hand); same warnings as above. `updateContributionTag(repos, id,
      { kind?, taxYear? })` re-checks kind and tax year against the transaction's date;
      `removeContributionTag(repos, id)`.
- [ ] `recordDistribution(repos, { accountId, kind, date, grossCents, toAccountId, withholdingCents?, withholdingAccountId?, memo? })`:
      kind `qualified`, `early` or `rmd` (`rollover` → `ValidationError` pointing to
      rollovers); `withholdingCents` 0 ≤ w ≤ gross and, when > 0, `withholdingAccountId` is
      required (any non-placeholder, non-holding account the user picks); splits
      `Cash −gross`, `to +(gross − w)` (omitted when 0), `withholding +w` (omitted when 0);
      tax year = year(date). Warning when the account's Cash balance on that date would go
      below zero ("…Cash would be below zero after this withdrawal.") — never a block.
- [ ] `tagDistribution(repos, { transactionId, accountId, kind })` (net out of the subtree
      must be > 0; tax year = year of the transaction's date; `rollover` allowed for a
      hand-entered rollover), `updateDistributionTag`, `removeDistributionTag`.
- [ ] `recordRollover(repos, { fromAccountId, toAccountId, date, memo?, cash?: { amountCents }, inKind?: { holdingAccountId, quantity, lots? } })`:
      exactly one of `cash`/`inKind`; both accounts have plan types, differ, have the same
      `tax_treatment`, and `hsa` only with `hsa` (Q&A row P8). Cash: posts
      `from Cash −amount`, `to Cash +amount`. In kind: calls phase 1 `transferInKind`
      (`fromHoldingAccountId` must sit under `fromAccountId`; `toBrokerageId = toAccountId`),
      so lots keep their dates and basis. Both: tags `rollover` distribution on `from` and
      `rollover_in` contribution on `to`, tax year = year(date). No income account is
      touched and nothing counts toward a limit (row 12).

### Investment edits keep tags (`src/core/investments.ts`, targeted)
- [ ] In `replaceInvestmentTransaction` (including the transfer-in-kind path), read
      `tx.retirementTags.getForTransaction(oldId)` before the old transaction is deleted
      and `tx.retirementTags.reattach(newId, tags)` after the new one is recorded, inside
      the same database transaction. Nothing else in `investments.ts` changes;
      `updateInvestmentTransaction` keeps the id, so it needs no change.

### Views
- [ ] `contributionProgress(repos, taxYear): Promise<ContributionProgress>`:
      reads tags (`listContributions({ taxYear })`), accounts, limits for the year
      (`contributionLimits.list(taxYear)`) and settings. Groups per Q&A row P7, each
      `{ id, label, accountIds, contributedCents, baseLimitCents | null, catchUpCents | null,
      catchUpIfEligibleCents | null, limitCents | null, remainingCents | null,
      percentBp: bigint | null, status: "under" | "at" | "over" | "no_limit", message }`
      (`percentBp` per Q&A row P13: contributed × 10,000 ÷ limit, half away from zero once, BigInt; null without a limit); group ids
      `deferrals_401k`, `deferrals_457b`, `deferrals_simple`, `ira`, `hsa`, and
      `additions:{accountId}` per 401k/403b/roth_401k/sep_ira account (a sep_ira's group counts its **employer** contributions only; its personal contributions count toward `ira`, Q&A rows P6-P7). A group appears when
      the book has an account of its plan types or a tag in that year. Catch-up per Q&A row
      P2 (the `deferrals_457b` group uses the elective catch-up rows, `elective_catch_up_50` / `elective_catch_up_60_63`): age = taxYear − birthYear; 60-63 uses the `*_catch_up_60_63` row when present for
      the year, else the age-50 row; IRA catch-up at 50+; HSA catch-up at 55+; with no birth
      year `catchUpCents` is null and `catchUpIfEligibleCents` holds the age-50 amount (HSA:
      the 55+ amount). HSA limit uses `hsa_family` when the settings say family for that
      year, else `hsa_self` with message "Coverage not set for {year}; using self-only."
      `annual_additions` groups add the applicable elective catch-up to the limit and say
      "Estimate". A catch-up that applies but has no row for the year adds nothing and the
      message says "No {catch-up label} entered for {year}." A missing base limit row → `no_limit` with "No {label} limit entered for
      {year}. Add it in Settings → Retirement." `rollover_in` never counts. Tags whose
      derived amount is ≤ 0 are left out and listed in `tagWarnings` with date and account.
      `overLimitWarnings(progress): string[]` gives the plain messages used by record/tag.
- [ ] `distributionSummary(repos, taxYear)` → per account and kind, total cents and the tags.
- [ ] `untaggedActivity(repos, accountId, taxYear)` → `listUntagged` from `{taxYear}-01-01`
      to `contributionDeadline(taxYear)`, excluding the accounts of every
      `INVESTMENT_INCOME_PATHS` entry and `INVESTMENT_FEES_PATH` that exist (so dividends,
      interest, gains and fees inside the account do not show).
- [ ] `listRetirementAccounts(repos, asOf)` → every non-archived investment account with a
      plan type: account, details, plan type, `cashCents` (sum of its non-holding
      descendants via `sumSplitsByAccount(asOf)`), `holdingsValueCents` (priced holdings
      from phase 1 `holdings`), `unpricedHoldings` count, `valueCents`.
- [ ] `taxTreatmentTotals(repos, asOf)` → `{ taxable, tax_deferred, tax_free }` cents over
      every non-archived investment account (brokerage and metals vault included, by their
      `tax_treatment`), plus `unpricedHoldings` and `accountCount` per treatment (Q&A P12).
- [ ] `afterTaxEstimate(totals, rateBp)` (pure) → `{ rateBp, taxable, taxDeferredBefore,
      taxDeferredAfter, taxFree, total, isEstimate: true }` with
      `taxDeferredAfter = divRoundHalfAway(BigInt(taxDeferred) × BigInt(10000 − rateBp), 10000n)`;
      `rateBp` outside 0-10,000 → `ValidationError` (Q&A row P9).
- [ ] Sheltered income unchanged: no change to how phase 1 posts gains, dividends or
      interest (row 11).

## Acceptance Criteria

All values below are invented; limits for progress tests are set by the test on invented
year 2031 with `contributionLimits.set` (one case also reads the 2026 seed rows).

1. Tax-year rules: `contributionDeadline(2026)` = `2027-04-15` (Thursday);
   `contributionDeadline(2025)` = `2026-04-15`; a weekend April 15 moves to the Monday
   (2028 → `2029-04-16`, a Sunday; 2033 → `2034-04-17`, a Saturday); a personal IRA contribution dated 2027-03-01 tagged
   2026 is accepted without warning, dated 2027-04-20 tagged 2026 is accepted with the
   deadline warning, tagged 2025 is refused; an employee deferral dated 2027-01-05 tagged
   2026 is refused — verification: unit test (`npx vitest run tests/core/retirement.test.ts`).
2. Recording: IRA personal contribution from checking (+ tag), paycheck tagged as deferral,
   employer contribution creates Income › Investments › Employer Contributions and posts to
   it, each balanced to 0 and readable through `listContributions`; a kind not allowed for
   the plan (employer into a Roth IRA) is refused — verification: unit test.
3. Progress (2031 invented limits, birth year cases 1985 / 1978 / 1969 / null): over-limit
   contribution is recorded and returns a warning; age 46 → base only, 53 → +age-50
   catch-up, 62 → +60-63 catch-up, null → `catchUpIfEligibleCents` set; 401(k) + Roth 401(k)
   deferrals share one group; 457(b) is its own group; HSA family vs self; missing row →
   `no_limit`; rollover_in excluded; a tag edited to zero net is in `tagWarnings`; one case
   on the 2026 seeds (IRA limit 750000) — verification: unit test.
4. Distributions and rollovers: a qualified withdrawal with withholding posts three
   balanced splits; an early one is tagged `early`; `rollover` refused in
   `recordDistribution`; a cash rollover between two tax-deferred accounts tags both sides
   and touches no income account; an in-kind rollover moves lots with their open dates and
   basis; traditional → Roth rollover and HSA → IRA are refused — verification: unit test.
5. Investment edit keeps tags: an in-kind rollover edited with
   `replaceInvestmentTransaction(…, "transfer_in_kind", …)` returns a new id that carries
   both tags; a cash rollover edited through the ledger's `updateTransaction` (same id,
   new amount) keeps both tags and their amounts follow the edit; existing `tests/core/investments-*.test.ts` stay green — verification:
   unit test + `npx vitest run tests/core/investments-edit.test.ts`.
6. Totals and estimate: hand-computed BigInt cases (a taxable brokerage with a priced and an
   unpriced holding, a 401(k), a Roth IRA, an HSA); estimate at 2250 bp on
   tax-deferred 123456789 cents → 95679011 (123456789 × 7750 / 10000 = 95679011.475,
   half away from zero); rate 10001 refused — verification: unit test.
7. No float math in the new file — verification: command output
   `grep -nE "parseFloat|toFixed|Math\.(round|floor|ceil|pow)" src/core/retirement.ts`
   prints nothing (exit 1); true positive recorded in `criteria-evidence.md`.
8. No limit amount in code — verification: command output
   `rg -n -e '\b(2350000|2450000|2550000|700000|750000|430000|440000|450000|855000|875000|900000|7000000|7200000|7500000)\b' -g 'retirement*.ts' -g 'contribution-limits.ts' -g 'retirement-tags.ts' -g 'Retirement*.tsx' -g 'ContributionDialog.tsx' -g 'WithdrawalDialog.tsx' -g 'retirement-labels.ts' src`
   prints nothing (exit 1; scoped to phase 3 files, since other code may legitimately hold these numbers); true negative and positive recorded in `criteria-evidence.md`.
9. Full suite, lint, typecheck green — verification: `npm test`, `npm run lint`, `npm run typecheck`.

## Files to Read

- see `reads` above.

## Files to Create / Change

- Exactly the `writes` list above.

## Constraints

- Must: BigInt for every product/ratio; SQL only through repositories (no SQL in
  `retirement.ts`); dates as ISO strings, no `new Date()` for "today" inside logic (callers
  pass `asOf`/`date`); invented values (rule 6); plain-English messages that never give tax
  advice ("fin-app records; it doesn't give tax advice" is the help topic's job).
- Must NOT: change lot, gain or Retirement Gains posting; change any repository, schema,
  UI; undo any phase 2 line; add packages.

## Verification

- Targeted: `npx vitest run tests/core/retirement.test.ts tests/core/investments-edit.test.ts tests/core/investments-operations.test.ts`
- Full (rung 3 via `terminal`): `npm test`, `npm run lint`, `npm run typecheck`.
