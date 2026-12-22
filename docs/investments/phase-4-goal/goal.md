# Goal: investments-metals (phase 4 of the investment module)

> **Revision 2026-12-22 (resume, user decisions).** (1) Products store **series, mint, country and
> year** as their own fields (Q&A P16), and the product dialog offers a **built-in list of common
> bullion products** that pre-fills them (P17). (2) Phases 1–3 are on `main` (0.34.0, PR 79), so
> there is no cross-goal ordering. Phase 4 adds a **new migration `0038_metal_products.sql`**
> (version 38), ships as **0.35.0** with its own `## [0.35.0]` CHANGELOG section and its own PR on
> branch `feat/investments-metals`. Task 05 also fixes two phase 3 help sentences (follow-up F14).

## Problem Statement

Phases 1 and 2 can hold a metal only as a commodity counted in troy ounces and priced at
spot. Real holdings are coins, bars and rounds: a number of pieces of a product with a
fineness and a fine weight, bought at a premium over melt and kept in a home safe, a bank
box or a depository. The user cannot see how many fine ounces of each metal they own, where
the pieces are, what they are worth at melt, or how much premium they paid. Phase 4 adds
metal products (pieces as quantity, exact fineness and fine weight in troy ounces or
grams), melt value derived from a per-metal spot price with one rounding, storage
locations with moves that are not sales, premiums per lot, an optional "value by my
prices" override for numismatic pieces, the collectible flag kept for phase 6, and a
**Metals** page.

Research brief: `_memory/research/investment-module.md` (bullet "Metals").
Phase 1: `docs/investments/phase-1-goal/`. Phase 2 (live prices, merged in 0.33.0):
`docs/investments/phase-2-goal/`. Phase 3 (retirement, merged in 0.34.0):
`docs/investments/phase-3-goal/`.

## Discovery Summary (Phase 1 Q&A)

Rows 1-10 come from the plan the user approved on 2026-12-21 ("remove token constraint and
complete this feature development, make version 0.32.0" — superseded: this goal ships as 0.35.0, row 10) and the research brief. Rows
P1-P15 are planner decisions where the plan was silent; the user should hear about them
(each is cheap to change before task 02 is built). The evaluator checks every row.

| # | Question | Answer |
|---|----------|--------|
| 1 | What a metal holding is | A commodity of kind `metal` with product details: metal (gold, silver, platinum, palladium), form (coin, bar, round, other), fineness, fine weight per piece. Quantity is pieces. |
| 2 | Melt value | pieces × fine troy ounces per piece × spot price per troy ounce, computed in BigInt and rounded half away from zero **once**, to cents. |
| 3 | Spot price | Per metal, from the `prices` table (phase 2 refreshes it from goldprice.dev when live prices are on; the user can always type it). |
| 4 | Buying and selling | Reuse phase 1 buy/sell: lots, FIFO/specific lots, short/long gains. Pieces are the quantity. |
| 5 | Premium | Purchase cost (fee included) minus melt at the purchase date, per lot, shown only when a spot price dated exactly that day exists. |
| 6 | Storage locations | A user-editable list (home safe, bank box, depository, …); every lot is at one location; pieces move between locations without a sale. |
| 7 | Valuation | Melt value and market/manual value both shown; a product may be valued by the user's own prices instead of melt (numismatic). |
| 8 | Collectible flag | Kept on the commodity (`commodities.collectible`, phase 1 column) for phase 6's capital gains report; no tax math here. |
| 9 | Metals page | In the Investments module: holdings by metal and by location, total fine ounces per metal, melt value, premium paid. |
| 10 | Schema / version / process | **New migration file `src-tauri/migrations/0038_metal_products.sql`** (0035 shipped in 0.32.0, 0036 in 0.33.0, 0037 in 0.34.0), additive and integer-only; register it as version 38 and update `EXPECTED_TABLES` in `src-tauri/src/db.rs` in the same task. Version **0.35.0** (task 05 bumps package.json, package-lock.json, src-tauri/Cargo.toml, src-tauri/Cargo.lock, src-tauri/tauri.conf.json) with a new `## [0.35.0]` CHANGELOG section; the Investments help topic gets phase 4 lines. `/feature` workflow, own PR, no merge without the user's word. |
| P1 | Where spot lives | One **spot commodity per metal**: kind `metal`, symbol `XAU`, `XAG`, `XPT` or `XPD`, no product row, `quote_source 'goldprice'`, `quote_symbol` = the symbol, price per troy ounce at its `price_scale`. Phase 2 already refreshes exactly that shape. A product never has a live quote source and may not use those four symbols. The spot commodity is created on demand (first product of that metal, or the first typed spot price). |
| P2 | Fineness storage | Integer parts per million (`fineness_ppm`, 1-1,000,000): 0.9999 → 999,900; 0.9167 → 916,700; 0.99999 → 999,990. Typed as a fraction ("0.9999", ".999", "1") or in parts per thousand ("999.9", "916.7"; 100-1000). More precision than ppm is refused, never rounded. |
| P3 | Weight unit | Stored **in the unit the user typed**, troy ounces or grams, scaled by 10^6 (`fine_weight`, `gross_weight`), so a 1 kg bar stays exactly 1000 g. Grams become troy ounces only inside the melt and ounce formulas, with the exact definition 1 troy oz = 31.1034768 g (fraction 311034768 / 10^7), and the single rounding happens at the end. No stored value is ever converted. |
| P4 | Fine weight from gross | The product dialog takes the fine weight directly, or gross weight × fineness: that product is rounded half away from zero to 10^-6 of the unit and the dialog says "rounded" when a remainder was dropped. Gross weight is optional and kept for reference. |
| P5 | Pieces | New products use `quantity_scale = 1` (whole pieces). A metal commodity made before phase 4 keeps its scale (the commodities repo refuses a scale change once held); the formulas divide by the scale, so both work. |
| P6 | Locations | A location **is an investment account of kind `metals_vault`** (phase 1 kind) named after the place, e.g. "Home safe"; `institution` holds the bank or depository. Each has the phase 1 **Cash** child. A product held there is a phase 1 holding account under it, so lots, gains and the register work unchanged, and a lot's location is its holding account's parent. Rejected: a separate location table per lot, because phase 1 rebuilds lots (new ids, new open splits) on every edit, which would lose a per-lot tag. |
| P7 | Moving pieces | A move is phase 1 `transferInKind` from one location to another: no sale, no income, lots keep their open date and basis (oldest first, or chosen lots). A move between accounts with different tax treatments is refused (it would be a contribution or a distribution, phase 3's business). |
| P8 | Paying for a buy | The metals Buy dialog has **Paid from** (default: the location's Cash). Another bank, cash or credit card account adds a funding transfer into the location's Cash, posted in the same database transaction as the buy. Sale proceeds land in the location's Cash (phase 1 Sell dialog reused). |
| P9 | Spot on the purchase date | The metals Buy dialog shows the spot price dated that day when one exists; when none exists it offers an optional **Spot that day** field, saved as a `manual` price of the spot commodity for that date with the buy. Never offered when a price for that date exists. Premiums need it; history is not back-filled from any service. |
| P10 | Value by | A product row has `value_by`: `melt` (default) or `price`. `price` uses the product's own latest price on or before the date (any source: manual now, imports in phase 5); with no such price it falls back to melt and says so. `melt` ignores product prices for valuation; the Metals page still shows them as "Your price". |
| P11 | Portfolio and holdings | Phase 1 `holdings()` values metal products by this rule (new optional fields `valuation` and `spotPrice` on `HoldingPosition`), so the Portfolio page, its card and phase 3's account values include metals. The Portfolio shows "Melt value (spot on <date>)" instead of **No price** for such rows. |
| P12 | Collectible default | New products start with `collectible = 1` (IRS Publication 550 lists gold, silver and platinum bullion among collectibles for capital gains); the user can untick it. Spot commodities start with 0. |
| P13 | Ounce holdings | A holding of a spot commodity itself (phase 1/2 style, quantity in troy ounces) counts on the Metals page as "ounces" of that metal at melt = its own spot value; no premium (no product). A metal commodity with neither product details nor a spot symbol is listed under **Needs details** with an **Add details** action. |
| P14 | Display rounding | Fine ounces are exact fractions in the core; the page shows them to 4 decimals (half away from zero, display only). Premium percent is basis points of melt, rounded half away once. Totals of melt per metal and per location are sums of the per-holding rounded cents, so rows add up to the total. |
| P15 | Selling | Phase 1's **Sell** dialog is reused unchanged from the Metals page (holding preselected); its share count is the number of pieces, and the help says so. Its gains and lots work as for any holding. |
| P16 | Product identity | A product row also stores optional **series** (e.g. "American Silver Eagle"), **mint** (e.g. "U.S. Mint", "Royal Canadian Mint"), **country** (e.g. "United States") as trimmed text (≤ 100 characters each, empty → NULL) and **year** (integer 1000–9999, NULL = random or unknown year). They are descriptive only: never used in melt, premium or tax math. The product name defaults to "<year> <series> <weight> <form>" built from the fields (e.g. "2027 American Silver Eagle 1 oz coin") and stays editable; once the user edits the name it is no longer rebuilt. Grade, certification, denomination, packaging and size stay in the name (user choice 2026-12-22). |
| P17 | Common bullion list | The product dialog has **Start from a common product** (optional): a built-in, read-only list in `src/core/metal-catalog.ts` (entries listed in task 02). Picking one fills metal, form, fineness, unit, fine weight, gross weight (when kept), series, mint and country; the user still types year, quantity and price and may change any filled field. Nothing is fetched from a dealer or the network. **Data rule (revised after plan check #01):** (1) the issuer's stated **fine content** is authoritative and stored exactly in the unit the issuer states it (troy oz for coins and oz bars, grams for gram/kg bars); (2) each entry stores fine and gross in that one unit, scaled by 10^6; (3) a published gross weight is converted to that unit (exact fraction, rounded half away to 10^-6) and kept only when it is ≥ the fine weight **and** within the 0.05% tolerance of rule (4), otherwise the entry's gross is null (e.g. a coin whose published 31.103 g gross is below its 1 troy oz fine content); (4) the catalog test asserts, for entries with gross, that gross ≥ fine and that |gross × fineness_ppm / 10^6 − fine| ≤ 0.05% of fine (issuers publish rounded figures); for entries without gross it asserts only fine > 0 and fineness in range. |
| P18 | Phase 3 help fixes | Task 05 corrects two Retirement help sentences found by phase 3's audit (follow-up F14): the prior-year default and deadline warning apply to **personal** contributions only, and "Over limit" is a limit-group status on the Retirement page. (added 2026-12-22) |

## Recalled memory

- 20261222T152912Z-c371b5ef (pitfall): adding a module page or settings section breaks the pinned lists in tests/modules/shell-registry.test.tsx and page-slots.test.tsx — task 04 owns both.

## Success Criteria

- [ ] A fresh book and a v37 book both migrate to schema 38 (new migration 0038) with the new `metal_products` table; every
      phase 1-3 table, row and test is unchanged.
- [ ] The user can add a coin in troy ounces and a bar in grams, set a spot price per metal,
      buy pieces into a location paid from a checking account, move some pieces to another
      location, and sell pieces with the phase 1 Sell dialog; every transaction balances in
      cents and every lot keeps its date and basis.
- [ ] Melt value, total fine ounces per metal and premiums equal hand-computed BigInt values
      (one rounding, half away from zero), including a gram product and a half-cent case.
- [ ] A product set to "value by my prices" uses its own price and falls back to melt
      without one; the Portfolio's holdings include metals at melt.
- [ ] Premium shows for a lot only when a spot price dated its open date exists.
- [ ] The troy-ounce constant appears in exactly one source file; no float parsing in the
      new code (criteria-evidence).
- [ ] `npm test`, `npm run lint`, `npm run typecheck`, `cargo test` and
      `cargo clippy -- -D warnings` (manifest `src-tauri/Cargo.toml`) are green.

## Constraints

- CLAUDE.md non-negotiables: integer cents and scaled integers, BigInt for every product or
  ratio, SQL only in `src/core` repositories; tests use `openTestDb()` / fixtures; rule 6 —
  every test name, amount, date, product and location is invented ("Sample Gold Coin 1 oz",
  "Sample Home Safe", spot 2,345.678901).
- No new npm packages or crates. One new migration file, `0038_metal_products.sql`, in 0037's
  header and section-banner style; no existing migration is edited; no REAL columns.
- Phase 1 behaviour stays (lots, gains, the register, transfer in kind). Phase 2 and 3 files are
  edited only where a task below says so, by targeted insertion; phase 2's
  refresh code (`src/core/price-refresh.ts`, `src/price-quotes.ts`) is read, never edited.
- CLAUDE.md hard limits apply: the user approved about 10 agent runs (up to 12) and about 1.5M
  tokens for this goal (2026-12-22); stop and ask at 15 runs; 5 tasks; one evaluation per task.
- Nobody runs the app or `tauri dev` (a dev build would migrate the user's real book).
- When a task adds a module page or settings section, it owns `tests/modules/shell-registry.test.tsx`
  and `tests/modules/page-slots.test.tsx` pins too (pitfall from phase 3).
- fin-app records; it gives no tax or investment advice. The collectible flag is data only.

```yaml
phases:
  align_docs: false          # src/core/README.md is updated in task 05
  pull_request: true
  ladder: escalate
  parallel: true
  qa: skip
  trace: planner
```

`qa: skip` because screens are checked by component tests; no browser check (a dev build
would migrate the user's real book); the user looks at the screens on a test book.
`trace: planner` because the goal adds no destructive, security or infra surface (records only;
no network, no secrets; moves and buys post ordinary transactions).

## Cross-goal dependencies

Phases 2 and 3 are merged (0.33.0, 0.34.0), so there is no cross-goal ordering and no
`depends_on_external`. Tasks may edit files those phases wrote, by targeted insertion only, and
never undo a phase 2 or phase 3 line.

## Out of Scope

- Price history back-fill from any service; MetalCharts; non-USD spot; dealer buy/sell
  spreads or bid/ask; premium for metal held in an ounce holding (P13).
- Numismatic grading fields (grade, certificate number, population), denomination,
  packaging, diameter and thickness (the name holds them), pictures of pieces. (Series,
  mint, country and year are in scope since 2026-12-22: P16.)
- Tax math of any kind, including the collectibles rate (phase 6 reads the flag); IRA
  metals rules; sales tax on purchases.
- Allocated vs. unallocated pool accounting beyond P13; storage fees as anything but the
  phase 1 fee entry.
- Changes to phase 2's refresh logic, the Securities page, or phase 3's retirement code.
- Imports of metal holdings (phase 5) and reports (phase 6).

## Searches

Re-run by the orchestrator on 2026-12-22 at `c252a88` (main after 0.34.0), inline per CLAUDE.md hard limit 9.

- **S1** `rg -n -H 'holdings\(' src --glob '!_memory/**'` — 4 hits
  ```text
  src/core/investments.ts:2004:export async function holdings(
  src/core/retirement.ts:1064:    for (const h of await holdings(repos, { accountId: account.id, asOf })) {
  src/modules/investments/PortfolioCard.tsx:33:        for (const p of await holdings(repos, { asOf: localToday() })) {
  src/modules/investments/PortfolioPage.tsx:187:        const all = list.length === 0 ? [] : await holdings(repos, { asOf: localToday() });
  ```
- **S2** `rg -n -H 'HoldingPosition' src tests --glob '!_memory/**'` — 7 hits
  ```text
  src/core/index.ts:759:  HoldingPosition,
  src/core/investments.ts:1963:export interface HoldingPosition {
  src/core/investments.ts:2007:): Promise<HoldingPosition[]> {
  src/core/investments.ts:2019:  const out: HoldingPosition[] = [];
  src/modules/investments/PortfolioPage.tsx:113:  const [positions, setPositions] = useState<HoldingPosition[]>([]);
  src/modules/investments/PortfolioPage.tsx:20:  type HoldingPosition,
  src/modules/investments/PortfolioPage.tsx:59:function totalsOf(positions: readonly HoldingPosition[]): Totals {
  ```
- **S3** `rg -n -H 'createRepositories\(' src tests/support --glob '!_memory/**'` — 4 hits
  ```text
  src/book.ts:21:  const repos = createRepositories(db);
  src/core/index.ts:932:export function createRepositories(db: Database): Repositories {
  src/core/README.md:205:const repos = createRepositories(db);
  tests/support/test-db.ts:203:    repos: createRepositories(db),
  ```
- **S4** `rg -n -H 'LATEST_VERSION, 37|0037_retirement' src-tauri/src tests --glob '!_memory/**'` — 3 hits
  ```text
  src-tauri/src/db.rs:122:    (37, include_str!("../migrations/0037_retirement.sql")),
  src-tauri/src/db.rs:1361:        assert_eq!(LATEST_VERSION, 37, "latest migration should be version 37");
  tests/core/retirement-repositories.test.ts:407:      resolve(__dirname, "../../src-tauri/migrations/0037_retirement.sql"),
  ```
- **S5** `rg -n -H '"investments-(securities|retirement)"' src tests --glob '!_memory/**'` — 6 hits
  ```text
  src/modules/investments/index.tsx:18:      id: "investments-securities",
  src/modules/investments/index.tsx:24:      id: "investments-retirement",
  tests/modules/shell-registry.test.tsx:105:      "investments-securities",
  tests/modules/shell-registry.test.tsx:106:      "investments-retirement",
  tests/modules/shell-registry.test.tsx:137:      "investments-securities",
  tests/modules/shell-registry.test.tsx:138:      "investments-retirement",
  ```
- **S6** `rg -n -H 'settings-retirement' src tests --glob '!_memory/**'` — 3 hits
  ```text
  src/modules/investments/index.tsx:34:    { id: "settings-retirement", label: "Retirement", component: RetirementSettingsCard },
  src/modules/investments/RetirementPage.tsx:385:                                  onOpenPage("settings", { settingsTab: "settings-retirement" })
  tests/investments-retirement.test.tsx:109:      settingsTab: "settings-retirement",
  ```

## Consumers

| Surface | Consumer | Class | Evidence |
|---------|----------|-------|----------|
| `holdings()` values metal products at melt or own price | `src/core/investments.ts` | changes | task 03 |
| `holdings()` values metal products at melt or own price | `src/modules/investments/PortfolioCard.tsx` | unaffected | test: `tests/investments-register.test.tsx` |
| `holdings()` values metal products at melt or own price | `src/modules/investments/PortfolioPage.tsx` | changes | task 04 |
| `HoldingPosition` gains optional `valuation`, `spotPrice` | `src/modules/investments/PortfolioPage.tsx` | changes | task 04 |
| `HoldingPosition` gains optional `valuation`, `spotPrice` | `src/core/investments.ts` | changes | task 03 |
| `HoldingPosition` gains optional `valuation`, `spotPrice` | `src/core/index.ts` | unaffected | test: `tests/core/investments-flow.test.ts` |
| `Repositories` gains `metalProducts` | `tests/support/test-db.ts` | unaffected | test: `tests/core/investment-repositories.test.ts` |
| `Repositories` gains `metalProducts` | `src/book.ts` | unaffected | test: `tests/book-settings.test.ts` |
| `Repositories` gains `metalProducts` | `src/core/index.ts` | changes | task 02 |
| `Repositories` gains `metalProducts` | `src/core/README.md` | changes | task 05 |
| new migration 0038 (`metal_products`) registered as version 38 | `src-tauri/src/db.rs` | changes | task 01 |
| investments module page list gains `investments-metals` | `src/modules/investments/index.tsx` | changes | task 04 |
| investments module page list gains `investments-metals` | `tests/modules/shell-registry.test.tsx` | changes | task 04 |
| `holdings()` values metal products at melt or own price | `src/core/retirement.ts` | unaffected | test: `tests/core/retirement.test.ts` |
| new migration 0038 registered after 0037 | `tests/core/retirement-repositories.test.ts` | unaffected | test: `tests/core/retirement-repositories.test.ts` |
| settings section list (metals adds none; pinned tabs stay) | `src/modules/investments/RetirementPage.tsx` | unaffected | test: `tests/investments-retirement.test.tsx` |
| settings section list (metals adds none; pinned tabs stay) | `tests/investments-retirement.test.tsx` | unaffected | test: `tests/investments-retirement.test.tsx` |

## Tasks (dependency order)

| # | Task file | Layer | Depends on | External (phases 2/3) | eval_depth |
|---|-----------|-------|------------|-----------------------|------------|
| 01 | `01-schema.md` | SQLite migration (new 0038) + Rust/TS schema tests | — | — | full |
| 02 | `02-core-contract.md` | TS core: types, pure metal math, repository, barrel | 01 | — | full |
| 03 | `03-core-operations.md` | TS core: products, spot, locations, buy, move, overview, lots, `holdings()` valuation | 02 | — | full |
| 04 | `04-ui-metals.md` | React UI: Metals page, dialogs, Portfolio melt label | 03 | — | light |
| 05 | `05-flow-help-changelog.md` | flow test, help topic (+ phase 3 help fixes), src/core README, version 0.35.0 + CHANGELOG | 01-04 | — | light |

No Rust command layer: phase 4 adds no IPC (only the migration and its Rust schema test).

Estimated cost (approved 2026-12-22): 1 plan check + 5 implementers + 4 evaluators + 1 combined
task-05 evaluation and final audit ≈ 11 runs, about 1.5M agent tokens. Merge stays the user's call.
