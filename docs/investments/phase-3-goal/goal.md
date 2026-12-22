# Goal: investments-retirement (phase 3 of the investment module)

## Problem Statement

Phase 1 can already create a retirement or HSA account (`investment_accounts.kind`,
`retirement_type`, `tax_treatment`) and posts its realized gains to Income › Investments ›
Retirement Gains, but nothing knows what a contribution or a withdrawal is. The user cannot
see how much went into an IRA, 401(k) or HSA for a tax year, how close that is to the IRS
limit, what came out and why, or how the household's investments split between taxable,
tax-deferred and tax-free money. Phase 3 adds tax-year-tagged contributions and
distributions, an editable contribution-limits table seeded from IRS figures, a contribution
progress view that warns and never blocks, tax-treatment totals, and a clearly labelled
after-tax estimate at a user-entered assumed tax rate.

Research brief: `_memory/research/investment-module.md` (bullet "Retirement").
Phase 1: `docs/investments/phase-1-goal/`. Phase 2 (merged in 0.33.0, PR 78):
`docs/investments/phase-2-goal/`.

**Revision 2026-12-22 (resume):** phases 1–2 are on `main` (0.33.0). This goal adds a new
migration **0037**, ships as **0.34.0**, and shares one branch (`feat/investments-retirement-metals`)
and **one PR** with phase 4 (metals), which follows it (user, 2026-12-22). Plan-check items from
the first check are fixed: `parseTaxRateBp` (was `parsePercentToBp`, which collides with
business-parse), criteria evidence for every command criterion, the limit-number grep scoped
to phase 3 files, a BigInt `percentBp` on progress groups (P13), and the SEP rule (P6/P7).

## Discovery Summary (Phase 1 Q&A)

Rows 1-13 come from the plan the user approved on 2026-12-21 ("remove token constraint and
complete this feature development, make version 0.32.0"). Rows P1-P14 are planner decisions
taken where the plan was silent; the user should hear about them (each is cheap to change
before task 02 is built). The evaluator checks every row.

| # | Question | Answer |
|---|----------|--------|
| 1 | Which accounts | Investment accounts with a plan type: `retirement_type` 401k, 403b, 457b, roth_401k, traditional_ira, roth_ira, sep_ira, simple_ira, hsa; and `kind = 'hsa'` accounts. The **plan type** of an account is `retirement_type`, or `hsa` when `kind = 'hsa'` and `retirement_type` is null (phase 1 allows both ways of making an HSA; both behave the same). |
| 2 | Tax treatment | Kept from phase 1 (`tax_treatment`; defaults Roth and HSA `tax_free`, other plan types `tax_deferred`). |
| 3 | IRA contributions | A transfer into the account tagged with a tax year; the prior year is allowed until the filing deadline. |
| 4 | 401(k) deferrals | Come from a paycheck split: a paycheck transaction entered in the register with a split line into the plan's Cash account is tagged as an employee deferral. A direct "record a deferral" from a chosen account is also offered. |
| 5 | Employer match | Income into the account: Income › Investments › Employer Contributions → the plan's Cash. |
| 6 | Contribution limits | An editable table per tax year and limit kind, seeded with values verified on irs.gov (URLs recorded per row, below); never hard-coded in logic. A value that could not be verified is not seeded. |
| 7 | Progress vs limit | Per tax year, contributed vs limit; **warn, never block**. |
| 8 | Withdrawals | Recorded with a type: qualified, early, rollover, RMD. RMD is a label only; computing RMDs is later. |
| 9 | Tax-treatment view | Taxable / tax-deferred / tax-free totals across every investment account. |
| 10 | After-tax estimate | Uses a user-entered assumed tax rate; always labelled as an estimate. |
| 11 | Sheltered gains | Keep posting realized gains and income of sheltered accounts to Income › Investments › Retirement Gains (phase 1 behaviour unchanged). |
| 12 | Rollovers | Transfers between retirement accounts, in kind (phase 1 `transferInKind`) or cash; never income, never counted toward a limit. |
| 13 | Schema / version / process | **New migration `src-tauri/migrations/0037_retirement.sql`** (revised 2026-12-22: 0035 shipped in 0.32.0, 0036 in 0.33.0), additive and integer-only; register it as version 37 and update `EXPECTED_TABLES` in `src-tauri/src/db.rs` in the same task. Version **0.34.0** (bumped in task 05: package.json, package-lock.json, src-tauri/Cargo.toml, src-tauri/Cargo.lock, src-tauri/tauri.conf.json) with a new `## [0.34.0]` CHANGELOG section that phase 4 later extends; the Investments help topic gets phase 3 lines. `/feature` workflow; one PR together with phase 4, opened after phase 4; no merge without the user's word. |
| P1 | Whose limits | Limits are per person; phase 3 treats every account in the book as one person's. A spouse's accounts in the same book would be added together (a per-owner field is out of scope). |
| P2 | Catch-up eligibility | A book setting **birth year** (optional). Age = tax year − birth year. 50+ adds the age-50 catch-up; 60-63 uses the 60-63 catch-up instead when that row exists for the year; HSA catch-up at 55+. With no birth year, progress uses the base limit and shows the catch-up as "if you are 50 or older". |
| P3 | HSA coverage | A book setting per tax year: self-only or family; unset reads as self-only and says so. |
| P4 | Tag granularity | One tag per (transaction, account), in either the contribution or the distribution table, never both. Its amount is never stored: it is the net of that transaction's splits on the account and its sub-accounts, so a register edit that keeps the transaction id keeps the tag and its amount follows the edit. A paycheck that carries a deferral and an employer match into the same plan is tagged as one kind; record the match as its own transaction. |
| P5 | Tax year rules | Employee deferrals: the calendar year of the date only. Personal (IRA/HSA) and employer contributions: that year or the year before. A prior-year personal contribution dated after April 15 of the following year (moved to Monday when it falls on a weekend; holidays and disaster extensions are not modelled) is accepted **with a warning**. Rollovers and distributions: the calendar year of the date. |
| P6 | Which kinds each plan takes | 401k, 403b, roth_401k, 457b, simple_ira: employee_deferral, personal (after-tax; counts only toward the per-account total-additions estimate), employer, rollover_in. traditional_ira, roth_ira: personal, rollover_in. sep_ira: employer, personal (counts toward the IRA limit), rollover_in. hsa: employee_deferral, personal, employer, rollover_in. |
| P7 | Limit groups | 401(k)+403(b)+Roth 401(k) employee deferrals combined vs `elective_deferral`; 457(b) deferrals vs `deferral_457b` (its own pool); SIMPLE IRA deferrals vs `simple_deferral`; personal IRA contributions (traditional + Roth + SEP) vs `ira`; HSA (all three kinds) vs `hsa_self`/`hsa_family`; per account, employee + personal + employer into a 401k/403b/roth_401k, and **employer only** into a sep_ira (a SEP's personal contributions count toward `ira`, row P6; revised 2026-12-22), vs `annual_additions` (an estimate: catch-up is added to the limit, not subtracted from the total). |
| P8 | Rollover rule | Both accounts need a plan type, differ, and have the same tax treatment; an HSA only rolls to an HSA. Roth conversions and returns of excess contributions are out of scope. |
| P9 | After-tax math | Tax-deferred balances × (1 − rate); tax-free and taxable shown at value (no tax on taxable gains is estimated). Rate stored as integer basis points (0-10,000), typed as a percent with up to two decimals, parsed exactly. |
| P10 | Where settings live | In the book (`book_settings` key `retirement`), so every computer that opens the book sees the same rate, birth year and coverage. |
| P11 | SIMPLE "applicable plan" amounts | Only the general SIMPLE amounts are seeded (e.g. 2026 $17,000); the higher amounts for certain applicable SIMPLE plans ($18,100 for 2026) are not; the user can edit the row. |
| P12 | Valuation | An account's value = its non-holding sub-accounts' balances (Cash) + priced holdings' market value on the date; holdings with no price are left out and counted, as on the Portfolio page. |
| P13 | Progress percent | Each progress group carries `percentBp: bigint \| null` = contributed × 10,000 ÷ limit, rounded half away from zero once (BigInt), null when there is no limit; may exceed 10,000 when over. The UI shows whole percent from it (`aria-valuenow`, half away) and caps the bar width at 100%. (added 2026-12-22, plan check) |
| P14 | Rate parser name | The assumed-rate parser is `parseTaxRateBp` (business-parse already exports `parsePercentToBp`; the barrel forbids a second name). (added 2026-12-22, plan check) |

## Recalled memory

none (searched 2026-12-22: no retirement or contribution-limit records)

## Contribution limits seeded by task 01 (verified on irs.gov, 2026-12-22)

Amounts in US dollars; stored as integer cents. Every row stores the URL it was read from.

| limit_kind | 2025 | 2026 | 2027 |
|---|---|---|---|
| `elective_deferral` (402(g)) | 23,500 | 24,500 | 25,500 |
| `elective_catch_up_50` (414(v)(2)(B)(i)) | 7,500 | 8,000 | 8,500 |
| `elective_catch_up_60_63` (414(v)(2)(E)(i)) | 11,250 | 11,250 | 11,750 |
| `deferral_457b` (457(e)(15)) | 23,500 | 24,500 | 25,500 |
| `simple_deferral` (408(p)(2)(E), general) | 16,500 | 17,000 | 17,500 |
| `simple_catch_up_50` (414(v)(2)(B)(ii), general) | 3,500 | 4,000 | 4,000 |
| `simple_catch_up_60_63` (414(v)(2)(E)(ii)) | 5,250 | 5,250 | 5,250 |
| `ira` (219(b)(5)(A)) | 7,000 | 7,500 | 7,500 |
| `ira_catch_up_50` (219(b)(5)(B)) | 1,000 | 1,100 | 1,100 |
| `hsa_self` (223(b)(2)(A)) | 4,300 | 4,400 | 4,500 |
| `hsa_family` (223(b)(2)(B)) | 8,550 | 8,750 | 9,000 |
| `hsa_catch_up_55` (223(b)(3)) | 1,000 | 1,000 | **not seeded** |
| `annual_additions` (415(c)(1)(A)) | 70,000 | 72,000 | 75,000 |

Sources (each row's `source_url`):

- 2025 retirement rows: Notice 2024-80, https://www.irs.gov/pub/irs-drop/n-24-80.pdf
- 2025 HSA self/family: Rev. Proc. 2024-25, https://www.irs.gov/pub/irs-drop/rp-24-25.pdf
- 2025 HSA catch-up: Publication 969 (2025), https://www.irs.gov/publications/p969
- 2026 retirement rows except 415(c): IR-2025-111,
  https://www.irs.gov/newsroom/401k-limit-increases-to-24500-for-2026-ira-limit-increases-to-7500
- 2026 `annual_additions` and `deferral_457b`: COLA table,
  https://www.irs.gov/retirement-plans/cola-increases-for-dollar-limitations-on-benefits-and-contributions
- 2026 HSA self/family: Rev. Proc. 2025-19, https://www.irs.gov/pub/irs-drop/rp-25-19.pdf
- 2026 HSA catch-up: Publication 969 (2026 early-release draft), https://www.irs.gov/pub/irs-dft/p969--dft.pdf
- 2027 retirement rows: Notice 2026-66, https://www.irs.gov/pub/irs-drop/n-26-66.pdf
- 2027 HSA self/family: Rev. Proc. 2026-24, https://www.irs.gov/pub/irs-drop/rp-26-24.pdf
- 2027 HSA catch-up: no 2027 IRS page read states it (the $1,000 is statutory, but rule 6 of
  the plan says seed none when unverified), so it is not seeded; the user can add it.

## Success Criteria

- [ ] A fresh book and a v36 book both migrate to schema 37 (new migration 0037) with the three new tables and
      the 38 seeded limit rows; every existing row and every phase 1/2 test is unchanged.
- [ ] The user can record or tag an IRA contribution for the prior tax year in January to
      April, a paycheck deferral, an employer contribution, a withdrawal of each type, and a
      cash or in-kind rollover, each one balanced in cents.
- [ ] Contribution progress per tax year shows contributed vs limit (with catch-up when
      the birth year makes it apply) and an over-limit warning, and recording past a limit
      still succeeds.
- [ ] Every limit value comes from the `contribution_limits` table; editing a row changes
      progress; no limit number appears in `src/core` or `src/modules` (criteria-evidence).
- [ ] Rollovers post no income and count toward no limit; sheltered gains still post to
      Retirement Gains.
- [ ] Taxable / tax-deferred / tax-free totals and the after-tax estimate are exact BigInt
      results for hand-computed cases, and the estimate is labelled as one on screen.
- [ ] `npm test`, `npm run lint`, `npm run typecheck`, `cargo test` and
      `cargo clippy -- -D warnings` (manifest `src-tauri/Cargo.toml`) are green.

## Constraints

- CLAUDE.md non-negotiables: integer cents, BigInt for any product or ratio; SQL only in
  `src/core` repositories; tests use `openTestDb()` / fixtures; rule 6 — every test amount,
  name, date and institution is invented (public IRS limit figures may be read from the seed
  rows, never copied from a real statement).
- No new npm packages or crates. One new migration file, `0037_retirement.sql`, in 0035's
  header and section-banner style; no existing migration is edited; no REAL columns.
- Phase 1 behaviour stays (lots, gains, Retirement Gains posting, the register). Phase 2 is
  merged: tasks may edit files phase 2 also wrote, by targeted insertion only, and never undo a
  phase 2 line.
- CLAUDE.md hard limits apply: the user approved about 12 agent runs and about 1.8M tokens
  for this goal (2026-12-22); stop and ask at 15 runs; 5 tasks; one evaluation per task.
- Nobody runs the app or `tauri dev` (a dev build would migrate the user's real book).
- fin-app records; it gives no tax advice. Every screen and help line that shows a limit,
  a warning or an estimate says so in plain words.

```yaml
phases:
  align_docs: false          # src/core/README.md is updated in task 05 (saves a docs-phase run)
  pull_request: false        # one PR with phase 4, opened after phase 4 (user, 2026-12-22)
  ladder: escalate
  parallel: true
  qa: skip
  trace: planner
```

`qa: skip` because screens are checked by component tests; no browser check (a dev build
would migrate the user's real book); the user looks at the screens on a test book. `trace: planner` because the goal adds no destructive, security or infra
surface (records only; no network, no secrets).

## Cross-goal dependencies

Phase 2 is merged (0.33.0), so there is no cross-goal ordering and no `depends_on_external`.
Phase 4 (metals, `docs/investments/phase-4-goal/`) follows this goal on the same branch, builds
on its finished code (migration 0038), and ships in the same PR and version 0.34.0.

## Out of Scope

- RMD calculation, Roth conversions, recharacterizations, returns of excess contributions,
  early-withdrawal penalty math, IRA deductibility and Roth income phase-outs, the
  SIMPLE "applicable plan" higher amounts, 403(b) 15-year catch-up, 457(b) final-three-years
  catch-up, per-owner (spouse) limits, Forms 5498 / 1099-R / 8889 output, TXF codes for
  these. (The `HSA_CONTRIB` / `HSA_DIST` tax lines from migration 15 stay as they are.)
- Pension (defined benefit) plans, annuities, 529 plans.
- Metals details, imports, net worth / allocation / performance reports (phases 4-6).
- Changes to the Portfolio page or card.

## Searches

Re-run by the orchestrator on 2026-12-22 at `96ec718` (main after 0.33.0), inline per CLAUDE.md hard limit 9.

- **S1** `rg -n -H 'replaceInvestmentTransaction\(' src --glob '!_memory/**'` — 3 hits
  ```text
  src/modules/investments/BuyDialog.tsx:114:        await replaceInvestmentTransaction(
  src/modules/investments/ActivityDialog.tsx:303:        await replaceInvestmentTransaction(repos, editing.transaction.id, kind, input, {
  src/modules/investments/SellDialog.tsx:194:        await replaceInvestmentTransaction(
  ```
- **S2** `rg -n -H 'createRepositories\(' src tests/support --glob '!_memory/**'` — 4 hits
  ```text
  tests/support/test-db.ts:203:    repos: createRepositories(db),
  src/book.ts:21:  const repos = createRepositories(db);
  src/core/index.ts:852:export function createRepositories(db: Database): Repositories {
  src/core/README.md:200:const repos = createRepositories(db);
  ```
- **S3** `rg -n -H 'store\.getAll\(\)' src --glob '!_memory/**'` — 1 hit
  ```text
  src/book-settings.ts:91:    const stored = await store.getAll();
  ```
- **S4** `rg -n -H 'LATEST_VERSION, 36|0036_keyless_price_sources' src-tauri/src tests --glob '!_memory/**'` — 2 hits
  ```text
  src-tauri/src/db.rs:120:        include_str!("../migrations/0036_keyless_price_sources.sql"),
  src-tauri/src/db.rs:1357:        assert_eq!(LATEST_VERSION, 36, "latest migration should be version 36");
  ```
- **S5** `rg -n -H '"investments-securities"' src tests --glob '!_memory/**'` — 3 hits
  ```text
  tests/modules/shell-registry.test.tsx:105:      "investments-securities",
  tests/modules/shell-registry.test.tsx:136:      "investments-securities",
  src/modules/investments/index.tsx:16:      id: "investments-securities",
  ```

## Consumers

| Surface | Consumer | Class | Evidence |
|---------|----------|-------|----------|
| `replaceInvestmentTransaction` now carries retirement tags to the new id | `src/modules/investments/ActivityDialog.tsx` | unaffected | test: `tests/investments-dialogs.test.tsx` |
| `replaceInvestmentTransaction` now carries retirement tags to the new id | `src/modules/investments/BuyDialog.tsx` | unaffected | test: `tests/investments-dialogs.test.tsx` |
| `replaceInvestmentTransaction` now carries retirement tags to the new id | `src/modules/investments/SellDialog.tsx` | unaffected | test: `tests/investments-dialogs.test.tsx` |
| `Repositories` gains `contributionLimits`, `retirementTags` | `tests/support/test-db.ts` | unaffected | test: `tests/core/investment-repositories.test.ts` (builds repos through test-db today; the new members are additive) |
| `Repositories` gains `contributionLimits`, `retirementTags` | `src/book.ts` | unaffected | test: `tests/book-settings.test.ts` |
| `Repositories` gains `contributionLimits`, `retirementTags` | `src/core/index.ts` | changes | task 02 |
| `Repositories` gains `contributionLimits`, `retirementTags` | `src/core/README.md` | changes | task 05 |
| `book_settings` gains key `retirement` | `src/book-settings.ts` | unaffected | test: `tests/book-settings.test.ts` |
| new migration 0037 (three tables, seed rows) registered as version 37 | `src-tauri/src/db.rs` | changes | task 01 |
| investments module page list gains `investments-retirement` | `src/modules/investments/index.tsx` | changes | task 04 |
| investments module page list gains `investments-retirement` | `tests/modules/shell-registry.test.tsx` | changes | task 04 |
| investments settings sections gain `settings-retirement` | `tests/modules/page-slots.test.tsx` | changes | task 05 |
| `AddBrokerageDialog` gains optional `initialKind` | `src/modules/investments/PortfolioPage.tsx` | unaffected | test: `tests/investments-retirement.test.tsx` |

## Tasks (dependency order)

| # | Task file | Layer | Depends on | External (phase 2) | eval_depth |
|---|-----------|-------|------------|--------------------|------------|
| 01 | `01-schema.md` | SQLite migration (new 0037) + Rust/TS schema tests | — | — | full |
| 02 | `02-core-contract.md` | TS core: types, repositories, book setting, barrel | 01 | — | full |
| 03 | `03-core-operations.md` | TS core: record/tag, rollover, progress, totals, estimate | 02 | — | full |
| 04 | `04-ui-retirement.md` | React UI: Retirement page, dialogs, settings section | 03 | — | light |
| 05 | `05-flow-help-changelog.md` | flow test, help topic, src/core/README, version 0.34.0 + CHANGELOG | 01-04 | — | light |

No Rust command layer: phase 3 adds no IPC (only the migration and its Rust schema test).

Estimated cost (approved 2026-12-22): 1 plan check + 5 implementer runs + 5 evaluator runs +
1 final audit ≈ 12 runs, up to 14 with a `[structural]` re-check; about 1.8M agent tokens.
Merge stays the user's call.
