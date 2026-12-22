# Task 04: Metals page, dialogs and the Portfolio melt label

## Objective

The Investments module gains a **Metals** page: spot prices per metal (typed, or live from
phase 2 with a **Stale** badge), totals by metal (pieces, fine ounces, melt, value, cost,
premium paid), holdings grouped by location with their lots and premiums, the products and
locations lists, and a **Needs details** list. Dialogs add or edit a product, buy pieces,
move pieces, set a spot price, and add, rename or archive a location; **Sell** reuses phase
1's Sell dialog. The Portfolio page says **Melt value** instead of **No price** for a
product valued at melt.

## Dependencies

- `03-core-operations` (every core function and type this task calls)
- Phases 2–3 are on `main` (PortfolioPage.tsx, live-prices.ts, index.tsx, App.css and the module tests are their finished versions); targeted insertion only.

```yaml
# --- task ownership contract ---
writes:
  - src/modules/investments/MetalsPage.tsx            # new
  - src/modules/investments/MetalProductDialog.tsx    # new: add, edit, add details
  - src/modules/investments/MetalBuyDialog.tsx        # new
  - src/modules/investments/MoveMetalDialog.tsx       # new
  - src/modules/investments/SpotPriceDialog.tsx       # new
  - src/modules/investments/MetalLocationDialog.tsx   # new: add, rename, archive
  - src/modules/investments/MetalLotsTable.tsx        # new: lots of one holding with premiums
  - src/modules/investments/metal-labels.ts           # new: labels and small pure helpers (no components)
  - src/modules/investments/index.tsx                 # add page investments-metals after phase 3's pages
  - src/modules/investments/PortfolioPage.tsx         # targeted: melt label in the price cell
  - src/styles/pages/metals.css                       # new
  - src/App.css                                       # one @import line after phase 3's retirement.css line
  - tests/investments-metals.test.tsx                 # new
  - tests/modules/shell-registry.test.tsx             # pinned page ids gain investments-metals
  - tests/modules/page-slots.test.tsx                 # only if a pinned settings-tab list changes (phase 3 pitfall)
reads:
  - _memory/work/goals/investments-metals/goal.md
  - src/core/metals.ts                       # task 03
  - src/core/metal-valuation.ts              # task 03
  - src/core/metal-math.ts                   # task 02: parseFineness, formatFineness, fineFromGross, formatOunces, meltValueCents, premiumOf
  - src/core/metal-types.ts                  # task 02
  - src/core/price-refresh.ts                # phase 2: freshnessFor (read-only)
  - src/modules/investments/live-prices.ts   # phase 2: live on/off state and labels (read-only)
  - src/modules/investments/SellDialog.tsx   # phase 1: reused as is (props holdingAccountId, onClose, onSaved)
  - src/modules/investments/RetirementPage.tsx  # phase 3: newest page pattern in this module
  - src/modules/README.md                    # module rules, ESLint isolation, one component per file
  - src/modules/types.ts                     # ModulePageProps
  - src/modules/investments/data.ts          # listBrokerages, errorText, KIND_LABELS (read-only)
  - src/modules/investments/decimal.ts       # parseScaled, formatScaled (read-only)
  - src/modules/investments/BuyDialog.tsx    # dialog pattern, cents parsing via parseScaled(text, 100)
  - src/components/index.ts                  # Card, StatCard, Dialog, Field, Select, TextInput, DateInput, Money, DataTable, Button
  - tests/investments-dialogs.test.tsx       # component-test pattern for this module
  - tests/investments-live-prices.test.tsx   # phase 2: how its bridge is mocked
  - tests/modules/shell-registry.test.tsx
  - tests/modules/investments-module.test.tsx
  - src/core/metal-catalog.ts                        # task 02: METAL_CATALOG, defaultProductName, formatMetalWeight (reuse; do not re-implement weight formatting)
  - .claude/rules/typescript-ui.md
  - .claude/rules/tests.md
depends_on: ["03-core-operations"]
depends_on_external: []
owner: implementer
rewrite_semantics: whole-file          # new files; index.tsx, PortfolioPage.tsx, App.css, shell-registry test: targeted-insertion
eval_depth: light   # no later task builds on these screens as an interface
```

## Requirements (exhaustive — the evaluator verifies every item)

### Module wiring
- [ ] `index.tsx`: page `{ id: "investments-metals", label: "Metals", icon: <a lucide icon
      such as Gem>, component: MetalsPage }` after phase 3's page(s); nothing else changes.
- [ ] `shell-registry.test.tsx`: the Investments group's page ids and the palette order gain
      `investments-metals` in that position; no other pin changes.
- [ ] `App.css`: one `@import "./styles/pages/metals.css";` after phase 3's retirement line.
- [ ] All data access through `../../core` (never a deeper path); one component per file;
      `metal-labels.ts` exports no component.

### `metal-labels.ts`
- [ ] Labels: metals (Gold, Silver, Platinum, Palladium), forms (Coin, Bar, Round, Other),
      units ("troy oz", "g"), value by ("Melt value", "My prices").
- [ ] `parseWeight(text)` = `parseScaled(text, WEIGHT_SCALE)` (more than 6 decimals refused
      with its message); `formatWeight(value, unit)` (delegates to `formatMetalWeight` from `src/core/metal-catalog.ts`; no second implementation) → e.g. "1 troy oz", "100 g", "0.1 troy oz";
      `formatPremiumBp(bp)` → "4.09%" (BigInt/string math, no floats).

### Metals page (`MetalsPage.tsx`)
- [ ] Data from `metalsOverview(repos, { today: localToday() })`; reloads after every save.
- [ ] Header actions: **Add product**, **Buy**, **Add location**.
- [ ] **Spot prices** card: one row per metal: price per troy oz with its date and source
      label (as `priceSourceLabel` in `live-prices.ts` gives it, e.g. "Manual", "goldprice.dev", "Yahoo Finance (futures)"), or "No spot
      price"; **Set spot** opens the spot dialog. When phase 2's live prices are on (read
      through `live-prices.ts`) and `freshnessFor` says stale, a **Stale** badge, plus one
      line "Live prices refresh from Portfolio → Refresh prices." The page itself never
      starts a refresh and makes no `price_quotes_*` call.
- [ ] **By metal** table: Metal | Pieces | Fine oz | Melt value | Value | Cost | Premium paid,
      with a totals row for melt, value, cost and premium (cents sums from the overview);
      fine ounces with `formatOunces` (4 decimals); a metal with holdings but no spot shows
      "No spot price — Set spot". Ounce holdings (P13) count their ounces.
- [ ] **Holdings by location**: a section per location (name, institution): Product | Pieces
      | Fine oz | Melt value | Your price | Value (with "at melt" / "at your price") | Cost |
      Premium paid, and row actions **Lots** (expands `MetalLotsTable`), **Move**, **Sell**
      (phase 1 `SellDialog` with the holding preselected), **Edit product**.
- [ ] `MetalLotsTable`: Date bought | Pieces bought | Held | Cost | Spot that day | Melt then
      | Premium | Premium % from `metalLots`; a lot without a spot price for its date shows
      "—" and "No spot price for that day".
- [ ] **Products** card: every product (held or not): name, metal, form, fineness
      (`formatFineness`), fine weight (`formatWeight`), value by, "Collectible" when set;
      **Edit**. **Needs details** card (only when non-empty): each commodity with **Add details**.
- [ ] **Locations** card: each metals-vault location with institution, **Rename**,
      **Archive** (the refusal message from the core is shown in the dialog). With no
      location, an empty state "Add a place where you keep metal" and quick buttons
      **Home safe**, **Bank box**, **Depository** that open the location dialog prefilled.
- [ ] Text on the page says plainly that melt value is pieces × fine ounces × spot, that
      premium needs a spot price for the purchase day, and "fin-app keeps records; it does
      not give tax or investment advice."

### Dialogs
- [ ] (revised 2026-12-22, P16/P17) `MetalProductDialog` first offers **Start from a common product** (optional select over `METAL_CATALOG`, grouped by metal; picking one fills the fields below, each still editable) and adds **Series**, **Mint**, **Country** and **Year** (optional; blank year = random year) fields; Name defaults to `defaultProductName(...)` and stops following the fields once the user edits it.
- [ ] `MetalProductDialog` (add / edit / add details): Name, Symbol (optional), Metal,
      Form, Fineness (text; `parseFineness`; shows the parsed value back with
      `formatFineness`), Unit (troy oz or grams), **Fine weight** or **Gross weight and
      fineness** (then fine = `fineFromGross`, shown with "rounded to 6 decimals" when
      `rounded`), optional gross weight, Value by (**Melt value** / **My prices**),
      **Collectible** checkbox (ticked by default for a new product, hint: "Physical
      precious metals are generally collectibles for US capital gains. fin-app only keeps
      this for a later capital gains report."). Errors from the core are shown, not thrown.
- [ ] `MetalBuyDialog`: Date, Product, **Kept at** (metals-vault locations first, then
      other open investment accounts), Pieces (`parseScaled` at the product's
      `quantity_scale`), Total price, Fee, **Paid from** (default the location's Cash; then
      open bank, cash and credit card accounts), and spot: when a spot price dated that day
      exists, read-only "Spot on <date>: $X/oz"; otherwise an optional **Spot that day**
      field. A preview line "Melt at that spot: $M · Premium: $P (x.xx%)" from
      `meltValueCents`/`premiumOf`. Save → `recordMetalBuy`.
- [ ] `MoveMetalDialog`: From (holding, preselected), **To** (open investment accounts with
      the same tax treatment, the current location excluded), Pieces, Date, lots
      **Oldest first** or **Choose lots** (pieces per open lot from `metalLots`, must add
      up). Save → `moveMetal`. Text: "A move is not a sale: the pieces keep their purchase
      date and cost."
- [ ] `SpotPriceDialog`: Metal, Date (default today), Price per troy oz; save →
      `setSpotPrice`; note "Manual prices win over live prices for the same date."
- [ ] `MetalLocationDialog`: Name, Institution (optional); add → `createMetalLocation`,
      edit → `updateMetalLocation`; **Archive** → `archiveMetalLocation`.

### Portfolio (`PortfolioPage.tsx`, targeted)
- [ ] In a holding row whose `valuation` is `"melt"`, the price cell reads
      "Melt value (spot on <spotPrice.date>)" instead of **No price** (goal P11 wording); `"price"` rows and
      every non-metal row render exactly as before (phase 2's source label and badges kept).

### Tests (`tests/investments-metals.test.tsx`, invented values, real `openTestDb` repos)
- [ ] Empty state and quick-add (**Home safe** opens the dialog prefilled; saving lists it).
- [ ] Add a product through the dialog with fineness "916.7" → stored 916700; a gram
      product with gross 100 and fineness "0.999" → fine 99.9 g, not rounded; a gross/fineness
      pair that drops a remainder shows "rounded".
- [ ] Buy paid from an invented checking account with a typed spot: the page shows the
      hand-computed melt, premium paid and fine ounces; the lots table shows the premium and
      a "No spot price for that day" row for a second buy on another date.
- [ ] Move 1 piece to a second location: it appears under that location; an invented IRA
      is not offered as a target.
- [ ] **Set spot** changes the melt value shown; a **My prices** product with a manual price
      shows "at your price".
- [ ] With phase 2's live prices mocked on and an old live spot row, the **Stale** badge
      shows; with them off, no badge and no bridge call.
- [ ] `PortfolioPage` shows "Melt value (spot on …)" for a melt product and still shows
      **No price** for a stock without a price.
- [ ] (P16/P17) In the product dialog: picking a catalog entry fills metal, form, fineness, unit, fine weight, gross (when the entry has it), series, mint and country; the Name follows `defaultProductName` as series/year/weight change, and stops following after the user edits the Name; a blank Year is saved as null; the saved product shows its series, mint, country and year.

## Acceptance Criteria

1. Page, dialogs and Portfolio label behave as specified — verification:
   `npx vitest run tests/investments-metals.test.tsx`.
2. Module registry and existing module tests green — verification:
   `npx vitest run tests/modules tests/investments-dialogs.test.tsx tests/investments-live-prices.test.tsx tests/investments-retirement.test.tsx`.
3. No float parsing or rounding in the new UI files — verification: command output
   `grep -nE "parseFloat|toFixed|Math\.(round|floor|ceil|pow)" src/modules/investments/Metal*.tsx src/modules/investments/MoveMetalDialog.tsx src/modules/investments/SpotPriceDialog.tsx src/modules/investments/metal-labels.ts`
   prints nothing (exit 1); true positive on a scratch file recorded in criteria-evidence.md.
4. Screens are proven by component tests only — verification: unit test (no browser check: a
   dev build would migrate the user's real book; the user looks at the screens on a test book).
5. Full suite, lint and typecheck green — verification: `npm test`, `npm run lint`,
   `npm run typecheck`.

## Files to Read

- see `reads` above.

## Files to Create / Change

- Exactly the `writes` list above.

## Constraints

- Must: amounts through `parseScaled`/`formatScaled` and the core's BigInt helpers; no
  floats; invented values in tests (CLAUDE.md rule 6); keep phase 2's Portfolio refresh,
  summary and badges and phase 3's pages intact.
- Must NOT: edit `SellDialog.tsx`, `BuyDialog.tsx`, `SecuritiesPage.tsx`, `live-prices.ts`,
  any core file, or any CSS file but `metals.css` and the one `App.css` line.

## Verification

- Targeted: `npx vitest run tests/investments-metals.test.tsx tests/modules`
- Full (rung 3 via `terminal`): `npm test`, `npm run lint`, `npm run typecheck`.
