# Task 03: Metals core operations, valuation and views

## Objective

`src/core` can create and edit metal products, find or create the per-metal spot commodity
and record a spot price, keep storage locations (investment accounts of kind
`metals_vault`), buy pieces into a location (optionally paid from another account and with
the day's spot), move pieces between locations without a sale, and read a metals overview
(by metal and by location: pieces, fine ounces, melt, value, cost, premium) and per-lot
premiums. Phase 1 `holdings()` values metal products by the goal's rule (P10, P11), so the
Portfolio, its card and phase 3's account values include metals. Selling stays phase 1
`recordSell`.

## Dependencies

- `02-core-contract` (types, math, `metalProducts` repo)
- Phases 2–3 are on `main`: edit their finished files by targeted insertion only; never undo a phase 2 or 3 line.

```yaml
# --- task ownership contract ---
writes:
  - src/core/metal-valuation.ts            # new: spot lookup + product valuation (no import of investments.ts or metals.ts)
  - src/core/metals.ts                     # new: products, spot, locations, buy, move, overview, lots
  - src/core/investments.ts                # targeted: HoldingPosition optional fields; holdings() values metal products via metal-valuation.ts
  - src/core/index.ts                      # barrel exports for the two new files (targeted-insertion; ordered after task 02)
  - tests/core/metals.test.ts              # new
  - tests/core/metal-holdings.test.ts      # new: holdings() valuation rules
reads:
  - _memory/work/goals/investments-metals/goal.md  # Q&A rows 1-9, P1-P15
  - src/core/metal-types.ts                # task 02
  - src/core/metal-math.ts                 # task 02
  - src/core/repositories/metal-products.ts  # task 02
  - src/core/investments.ts                # createBrokerageAccount, addHolding, recordBuy, recordSell, transferInKind, holdings, BROKERAGE_CASH_NAME
  - src/core/investment-types.ts           # Commodity, InvestmentAccount, Price, Lot
  - src/core/repositories/commodities.ts   # list, get, create, update
  - src/core/repositories/prices.ts        # upsert, latest (manual wins on a date), listByCommodity
  - src/core/repositories/lots.ts          # listByAccount, listAssignmentsByLot
  - src/core/repositories/ledger.ts        # listAccounts, getAccount, updateAccount, archiveAccount, sumSplitsByAccount
  - src/core/ledger.ts                     # postTransaction, validation rules
  - src/core/money-math.ts                 # divRoundHalfAway, valueCents
  - src/core/retirement.ts                 # phase 3: its holdings() use (regression only)
  - tests/core/investments-operations.test.ts   # operation test style
  - tests/core/retirement.test.ts          # phase 3 regression that must stay green
  - tests/support/test-db.ts
  - .claude/rules/typescript-ui.md
  - .claude/rules/tests.md
depends_on: ["02-core-contract"]
depends_on_external: []
owner: implementer
rewrite_semantics: whole-file          # new files whole; investments.ts and index.ts: targeted-insertion
eval_depth: full   # task 04 (UI) and task 05 (flow test) consume these exports; changes phase 1's holdings()
```

## Requirements (exhaustive — the evaluator verifies every item)

### `src/core/metal-valuation.ts` (reads repos; imports types, `metal-math`, `money-math` only)
- [ ] `spotCommodity(repos, metal): Promise<Commodity | null>` — the commodity of kind
      `metal` whose symbol is `SPOT_SYMBOLS[metal]` (case-insensitive), archived or not,
      that has no `metal_products` row.
- [ ] `metalProductValue(repos, { commodity, product, quantity, asOf })` →
      `{ valuation: "melt" | "price" | null; price: Price | null; spotPrice: Price | null; meltCents: number | null; valueCents: number | null }`:
      `spotPrice` = `prices.latest(spot, asOf)` (null without a spot commodity or price);
      `meltCents` = `meltValueCents(quantity, commodity.quantity_scale, product, spot.price, spotCommodity.price_scale)`
      or null; when `value_by` is `price` and `prices.latest(commodity, asOf)` exists, that
      is `price`, `valueCents` = `valueCents(quantity, quantity_scale, price, price_scale)`
      and `valuation` `price`; otherwise `price` null, `valueCents = meltCents`, `valuation`
      `melt` (or null when melt is null). A `value_by = melt` product's own prices never
      change its value.

### `src/core/investments.ts` (targeted)
- [ ] `HoldingPosition` gains optional `valuation?: "melt" | "price"` and
      `spotPrice?: Price | null`, set only on rows whose commodity has kind `metal` and a
      `metal_products` row. Every other row is built exactly as before (same fields, same
      values; `valuation` and `spotPrice` absent).
- [ ] `holdings()` loads `repos.metalProducts.list()` once per call and, for a product
      row, uses `metalProductValue` for `price`, `marketValueCents` and
      `unrealizedGainCents` (null value → null gain, as today). A spot-commodity holding
      (ounces, P13) keeps phase 1 valuation at its own price. No other function changes;
      the import of `metal-valuation.ts` adds no import cycle (`metal-valuation.ts` does not
      import `investments.ts`).

### `src/core/metals.ts`
- [ ] **Spot:** `ensureMetalSpot(repos, metal)` returns `spotCommodity` or creates
      `{ kind: "metal", symbol: SPOT_SYMBOLS[metal], name: "<Gold|Silver|Platinum|Palladium> spot",
      quote_source: "goldprice", quote_symbol: SPOT_SYMBOLS[metal], collectible: false }`
      (default scales). `setSpotPrice(repos, metal, { date, price })` (price scaled at the
      spot's `price_scale`, > 0) ensures the spot and upserts a `manual` price; returns it.
      If a non-product metal commodity already uses the symbol (phase 1/2 data), it **is**
      the spot commodity (no second one is made).
- [ ] **Products:** `createMetalProduct(repos, input)` with
      `{ name; symbol?; metal; form; finenessPpm; weightUnit; fineWeight; grossWeight?; valueBy?; collectible?; series?; mint?; country?; year? }` (identity fields per P16, passed to `metalProducts.set`)
      creates in one `withTransaction` the commodity (`kind metal`, `quantity_scale` 1,
      default `price_scale`, `quote_source none`, `collectible` default **true**), the
      product row, and `ensureMetalSpot(metal)`; returns `{ commodity, product }`. Refuses a
      spot symbol (case-insensitive) and an empty name.
      `addMetalDetails(repos, commodityId, details)` makes an existing non-spot metal
      commodity a product: sets its `quote_source` to `none` (and `quote_symbol` null) and
      writes the row (details accept the same optional `series?, mint?, country?, year?`), keeping its `quantity_scale` (P5); refuses a non-metal or spot commodity.
      `updateMetalProduct(repos, commodityId, patch)` edits name, symbol, collectible and
      any product field (same validation) in one transaction.
- [ ] **Locations:** `listMetalLocations(repos, { includeArchived? })` → the investment
      accounts of kind `metals_vault` as `{ account, cash, details }`, in account order.
      `createMetalLocation(repos, { name, institution? })` = `createBrokerageAccount` with
      kind `metals_vault`. `updateMetalLocation(repos, id, { name?, institution? })` renames
      the placeholder account and sets `institution`, keeping the other details; refuses an
      account that is not a metals vault. `archiveMetalLocation(repos, id)` refuses (naming
      what is left) while any holding under it holds a non-zero quantity or its Cash
      balance is not zero (from `sumSplitsByAccount`), else archives the placeholder, its
      Cash and its holding accounts.
- [ ] **Buy:** `recordMetalBuy(repos, input)` with
      `{ date; memo?; locationId; commodityId; quantity; costCents; feeCents?; paidFromAccountId?; spotPrice? }`
      in one `withTransaction`: the commodity must be a product; the location any open
      investment account; `addHolding`; when `paidFromAccountId` is set and is not the
      location's Cash, first posts a transfer of cost + fee from it to the location's Cash
      (memo "Funds for <product name>"; the account must be an open, non-placeholder ASSET
      or LIABILITY account without a commodity); then `recordBuy`; when `spotPrice` is
      given, the spot must have no price dated exactly `date` (else `ValidationError`
      "A spot price for <date> is already recorded.") and it is saved as `manual` for that
      date. Returns `{ transaction, funding: Transaction | null, holdingAccountId, spotPriceSaved: Price | null }`.
      Any failure leaves nothing posted.
- [ ] **Move:** `moveMetal(repos, { date; memo?; fromHoldingAccountId; toLocationId; quantity; lots? })`
      — the holding's commodity must be kind `metal` (product or spot); the target an open
      investment account other than the holding's parent; both accounts' `tax_treatment`
      equal (else "Moving metal into or out of a retirement account is not a move between
      places."); calls `transferInKind` (lots keep open date and basis) with default memo
      "Move <name> to <location name>". Returns the transaction.
- [ ] **Lots:** `metalLots(repos, holdingAccountId)` → per stored lot, oldest first:
      `{ lot, piecesBought, piecesOpen, spotPrice: Price | null, meltAtPurchaseCents: number | null, premiumCents: number | null, premiumBp: number | null, openPremiumCents: number | null }`
      — `spotPrice` only when `prices.latest(spot, open_date)` is dated exactly `open_date`
      (Q&A row 5); melt for `piecesBought`; `premiumOf(cost_cents, melt)`;
      `openPremiumCents` = round_half_away(premium × piecesOpen / piecesBought). Null fields
      for a spot-commodity (ounce) holding.
- [ ] **Overview:** `metalsOverview(repos, { today })` →
      `{ spots, positions, byMetal, byLocation, locations, needsDetails }`:
      `spots`: the four metals in `METALS` order with `{ metal, commodity | null, price | null }`
      (latest on or before `today`); `positions`: every holding of a metal product or spot
      commodity with non-zero quantity from `holdings(repos, { asOf: today })`, each with
      location (parent account) id and name, product or null, metal, fine ounces
      (`Fraction`), melt, value, valuation, the product's own latest price ("Your price",
      shown even when valued by melt), cost basis, premium paid on open pieces (sum of
      `openPremiumCents`, null when no lot has a spot price) and the count of open lots
      without a spot price; `byMetal` (metals with positions, `METALS` order) and
      `byLocation` (locations with positions, account order): exact fine-ounce sums
      (`addFractions`), sums of the rows' rounded cents (P14), count of rows with no melt;
      `locations`: `listMetalLocations` (empty ones too); `needsDetails`: open metal
      commodities that are neither products nor spot commodities.
- [ ] Every public function and type is exported from the barrel (no collisions).

### Tests (invented values; spot 2,345.678901 gold and 31.234567 silver on 2031-03-03)
- [ ] `tests/core/metals.test.ts` includes one test that `createMetalProduct` and `addMetalDetails` round-trip `series`, `mint`, `country` and `year` (and a blank year saved as null).
- [ ] `tests/core/metals.test.ts` on `openTestDb()`, with "Sample Checking", locations
      "Sample Home Safe" and "Sample Bank Box", product A "Sample Gold Coin 1 oz" (gold,
      coin, fineness 916700, troy_oz, fine 1000000, gross 1090900) and product B
      "Sample Silver Bar 100 g" (silver, bar, 999000, gram, fine 99900000):
      1. creating A makes the gold spot once (a second product makes none); spot symbol and
         empty name refused; `addMetalDetails` on an invented phase 1 metal commodity with
         `quote_source goldprice` sets it to `none` and keeps its scale;
      2. buy 3 A on 2031-03-03 for 7,300.00 + 25.00 fee paid from checking with typed spot:
         a funding transfer of 732500 and a buy that both balance; spot saved `manual`;
         a second buy with a spot for that date is refused and posts nothing;
      3. buy 2 B the same day for 220.00 into the safe with typed silver spot;
      4. `metalLots`: A lot melt 703704, premium 28796, 409 bp; B lot melt 20064, premium
         1936, 965 bp; a lot bought on a day with no spot shows null premium;
      5. move 1 A to the bank box on 2031-04-01: no income split, the moved lot keeps
         2031-03-03 and cost 244167 (premium 9599); the safe lot shows 2 open, open premium
         19197; the A premium total on the overview is 28796;
      6. a move to an invented IRA (tax-deferred) is refused;
      7. `recordSell` of 1 A from the bank box on 2031-06-01 for 2,500.00 posts a short-term
         gain of 5833 (phase 1 behaviour);
      8. `metalsOverview` with gold spot 2,400.00 manual on 2031-06-01: gold row 2 pieces,
         fine ounces "2.0000", melt 480000; silver fine ounces "6.4237"; totals by metal
         and by location add up to the rows; an empty "Sample Depository" location is listed;
         an invented unconfigured metal commodity is in `needsDetails`;
      9. `archiveMetalLocation` refuses the safe (pieces left) and archives the emptied bank
         box once its Cash is moved out.
- [ ] `tests/core/metal-holdings.test.ts`: `holdings()` for a melt product (value = melt,
      `valuation` melt, `price` null, `spotPrice` set), a `value_by = price` product with a
      manual price (value from it, `valuation` price), the same without a price (falls back
      to melt), no spot at all (value null, counted as no price as today), a spot-commodity
      ounce holding (phase 1 valuation, no `valuation` field), and a stock holding
      byte-for-byte the same object shape as before.

## Acceptance Criteria

1. Operations, lots and overview with the hand-computed values above — verification: unit
   test (`npx vitest run tests/core/metals.test.ts`).
2. `holdings()` rules — verification: unit test (`npx vitest run tests/core/metal-holdings.test.ts`).
3. Phase 1 and phase 3 behaviour unchanged — verification:
   `npx vitest run tests/core/investments-flow.test.ts tests/core/investments-operations.test.ts tests/core/investments-edit.test.ts tests/core/investments-lots.test.ts tests/core/retirement.test.ts tests/investments-register.test.tsx tests/modules/investments-module.test.tsx`.
4. No float parsing or float rounding in the new core files — verification: command output
   `grep -nE "parseFloat|toFixed|Math\.(round|floor|ceil|pow)" src/core/metals.ts src/core/metal-valuation.ts`
   prints nothing (exit 1); true positive on a scratch file recorded in criteria-evidence.md,
   true negative recorded by the evaluator on the finished files.
5. The troy-ounce constant still has one source — verification: command output
   `rg -l '311034768' src` prints exactly `src/core/metal-math.ts`.
6. Full suite, lint and typecheck green — verification: `npm test`, `npm run lint`,
   `npm run typecheck`.

## Files to Read

- see `reads` above.

## Files to Create / Change

- `src/core/metal-valuation.ts`, `src/core/metals.ts`, `tests/core/metals.test.ts`,
  `tests/core/metal-holdings.test.ts` — new.
- `src/core/investments.ts` — `HoldingPosition` fields and the product branch of `holdings()` only.
- `src/core/index.ts` — exports only.

## Constraints

- Must: BigInt for every ratio; SQL only through repositories (no new SQL is needed);
  invented values (CLAUDE.md rule 6); keep phase 1's replay, lots and gains untouched.
- Must NOT: change `recordBuy`, `recordSell`, `transferInKind`, `replaceInvestmentTransaction`
  or phase 3's retirement code; edit phase 2's `price-refresh.ts`; add a schema change.

## Verification

- Targeted: `npx vitest run tests/core/metals.test.ts tests/core/metal-holdings.test.ts tests/core/investments-flow.test.ts tests/core/retirement.test.ts`
- Full (rung 3 via `terminal`): `npm test`, `npm run lint`, `npm run typecheck`.
