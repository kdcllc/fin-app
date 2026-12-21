# Task 04: Investments module UI

## Objective

An Investments module lets the user set up a brokerage account, add securities with manual
prices, record and edit investment transactions through dialogs, and see holdings on a
Portfolio page, all on top of the task 03 core (`src/core/investments.ts`). Books without
investments look exactly as before.

```yaml
# --- task ownership contract ---
writes:
  - src/modules/investments/**
  - src/modules/installed.ts
  - src/pages/register/RegisterGrid.tsx      # Shares, Price, Share balance columns only
  - src/pages/register/helpers.ts            # only if the columns need a formatter
  - src/pages/RegisterPage.tsx               # route investment edits/deletes; pass the holding's scales to RegisterGrid
  - src/styles/pages/investments.css
  - src/App.css                              # one @import line
  - tests/modules/business-module.test.tsx   # pinned module list
  - tests/modules/shell-registry.test.tsx    # pinned page order
  - tests/modules/page-slots.test.tsx        # only if needed
  - tests/modules/module-boundary.test.ts    # separate isolation check for the new module
  - tests/modules/investments-module.test.tsx
  - tests/investments-*.test.tsx
  - eslint.config.js                         # only a separate isolation pattern for the new module, per src/modules/README.md
reads:
  - src/modules/README.md
  - src/modules/types.ts
  - src/modules/business/index.tsx
  - src/core/investments.ts
  - src/core/investment-types.ts
  - src/core/repositories/{commodities,prices,lots,investment-accounts}.ts
  - docs/investments/phase-1-goal/HANDOFF.md
depends_on: ["03-core-operations"]
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: full
```

## Requirements (exhaustive — the evaluator verifies every item)

- [ ] Module `investments` per `src/modules/README.md`: nav group "Investments" after
      "Books"; `isActive` true when any `investment_accounts` row exists. A Settings
      section card "Investments" offers "Add brokerage account" when none exists (the way
      Business links setup), so the module can be turned on.
- [ ] **Portfolio page:** brokerage accounts with kind and tax treatment; per holding:
      security, quantity, cost basis, last price with its as-of date and source, market
      value, unrealized gain (amount and %), "No price" when none; totals per account and
      overall (market value only over priced holdings, with a count of unpriced ones).
      Buttons: Add brokerage account, Buy, Sell.
- [ ] **Holding detail** (from a Portfolio row): open lots (open date, quantity, adjusted
      basis), the holding's transactions (from `getRegister`) with Edit for Buy transactions and
      Delete for every kind (`deleteInvestmentTransaction`); other kinds show "delete and
      record again" until task 05 adds edit for every kind.
- [ ] **Securities and prices page:** list securities; add one (kind, symbol, name,
      quantity scale defaulting to 6 decimals, price scale 6 decimals); edit name/symbol;
      archive; enter a manual price for a date; price history for the selected security.
- [ ] **Dialogs:** Add brokerage account, Buy, Sell (lot picker, FIFO preselected; send
      `lots` only for a specific selection), Edit Buy. Inputs in user units converted by
      `src/modules/investments/decimal.ts` `parseScaled(text, scale)` (string split, BigInt,
      rejects more fraction digits than the scale, safe-integer check; cents = scale 100).
      Nothing saved until Save; core errors shown in the dialog. Use the `src/components`
      Dialog, following `tests/edit-transaction-dialog.test.tsx`.
- [ ] **Register:** for a holding account (`commodity_id` set) the register shows Shares,
      Price (amount ÷ quantity, display only) and Share balance columns; other accounts
      unchanged. Editing an investment transaction from the register opens the module's
      edit dialog instead of the generic editor (which core refuses).
- [ ] **Dashboard card:** portfolio market value and unrealized gain, hidden when the
      module is not active.
- [ ] Pinned module tests updated; ESLint isolation for the module added per the README.
- [ ] CSS in `src/styles/pages/investments.css`, following existing page styles; no new
      dependencies.

- [ ] **Resolutions from the plan check:** `isActive` = false when `repos.investmentAccounts`
      is undefined, else true on the first placeholder ASSET account (`ledger.listAccounts`)
      that has an `investmentAccounts.get` row; Portfolio lists brokerages the same way.
      Settings section `{id: "settings-investments", label: "Investments"}` whose card calls
      `onOpenPage("investments-portfolio", {setup: true})`; Portfolio opens Add brokerage
      account and calls `onModuleChanged()` after creating it. Register: an investment
      transaction is one with any split `quantity != null`; Shares/Price/Share balance show
      only when the selected account has `commodity_id`; Price uses `divRoundHalfAway`;
      `requestEdit` on an investment transaction opens the module's edit dialog (Buy) or
      explains delete-and-re-record; Delete routes to `deleteInvestmentTransaction`;
      Duplicate is disabled on those rows; holding accounts hide the blank entry row.
      ESLint: add the new module's pattern to the first block (investments files ignored
      there) and a new block for `src/modules/investments/**` with `CORE_DEEP` and
      `BUSINESS_FROM_OUTSIDE_CORE`; `RegisterPage.tsx` is its one named importer. Open-lot
      basis = `lot.cost_cents − Σ assignments.cost_cents`. Dashboard card returns null
      without a brokerage. Nav group "Investments" after "Books" (page order test changes).

## Acceptance Criteria

1. A component test creates a brokerage account, adds a security with a manual price,
   records a buy and a sale through the dialogs, and sees Portfolio and holding detail
   update with exact values — verification: component test (testing-library, jsdom).
2. Editing the buy from holding detail changes the sale's realized gain; deleting the sale
   reopens the lot — verification: component test.
3. Decimal inputs ("10.5" shares, "123.456789" price) convert exactly; invalid input is
   rejected — verification: unit test.
4. A book without investments shows no Investments nav group, an unchanged register and no
   dashboard card — verification: test.
5. Full suite, lint and typecheck green — verification: `npm test`, `npm run lint`,
   `npm run typecheck` (installed locally) and CI.

No browser screen check is possible in this build session (its browser cannot reach a
local dev server); the component tests are the screen evidence. The user can look at the
screens in a dev build.

## Constraints

- Must: all data access through `src/core` (no SQL in UI); integer cents and scaled
  integers; invented test data only; follow existing page and dialog patterns.
- Must NOT: change core behaviour, touch other modules' code, or add packages.
