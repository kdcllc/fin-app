# Goal: investments-metals (phase 4 of the investment module)

> **Revision 2026-12-22 (user decisions, before the plan check).** (1) Products store
> **series, mint, country and year** as their own fields (Q&A P16), and the product dialog
> offers a **built-in list of common bullion products** that pre-fills them (P17). (2) The
> schema no longer extends 0034: 0035 shipped in 0.32.0 and 0036 is PR 78's keyless price
> sources, so phase 4 adds a **new migration file, `0037_metal_products.sql`**, and the
> version, CHANGELOG section and PR are set when the goal is resumed. Every remaining
> reference to "extend 0034", `LATEST_VERSION` 34, 0.32.0 or PR 76 in this folder is
> superseded and must be reconciled in the plan check.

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
Phase 1: `docs/investments/phase-1-goal/`. Phase 2 (live prices, being built):
`docs/investments/phase-2-goal/`. Phase 3 (retirement, built before this goal):
`docs/investments/phase-3-goal/`.

## Discovery Summary (Phase 1 Q&A)

Rows 1-10 come from the plan the user approved on 2026-12-21 ("remove token constraint and
complete this feature development, make version 0.32.0") and the research brief. Rows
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
| 10 | Schema / version / process | **New migration file `src-tauri/migrations/0037_metal_products.sql`** (revised 2026-12-22: 0035 shipped in 0.32.0, 0036 is PR 78), additive and integer-only; register it in `MIGRATIONS` and update `EXPECTED_TABLES` in `src-tauri/src/db.rs` in the same task. Version, CHANGELOG section and PR are chosen when the goal is resumed; the Investments help topic gets phase 4 lines. `/feature` workflow, no merge without the user's word. |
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
| P11 | Portfolio and holdings | Phase 1 `holdings()` values metal products by this rule (new optional fields `valuation` and `spotPrice` on `HoldingPosition`), so the Portfolio page, its card and phase 3's account values include metals. The Portfolio shows "Melt at $X/oz spot" instead of **No price** for such rows. |
| P12 | Collectible default | New products start with `collectible = 1` (IRS Publication 550 lists gold, silver and platinum bullion among collectibles for capital gains); the user can untick it. Spot commodities start with 0. |
| P13 | Ounce holdings | A holding of a spot commodity itself (phase 1/2 style, quantity in troy ounces) counts on the Metals page as "ounces" of that metal at melt = its own spot value; no premium (no product). A metal commodity with neither product details nor a spot symbol is listed under **Needs details** with an **Add details** action. |
| P14 | Display rounding | Fine ounces are exact fractions in the core; the page shows them to 4 decimals (half away from zero, display only). Premium percent is basis points of melt, rounded half away once. Totals of melt per metal and per location are sums of the per-holding rounded cents, so rows add up to the total. |
| P15 | Selling | Phase 1's **Sell** dialog is reused unchanged from the Metals page (holding preselected); its share count is the number of pieces, and the help says so. Its gains and lots work as for any holding. |
| P16 | Product identity | A product row also stores optional **series** (e.g. "American Silver Eagle"), **mint** (e.g. "U.S. Mint", "Royal Canadian Mint"), **country** (e.g. "United States") as trimmed text (≤ 100 characters each, empty → NULL) and **year** (integer 1000–9999, NULL = random or unknown year). They are descriptive only: never used in melt, premium or tax math. The product name defaults to "<year> <series> <weight> <form>" built from the fields (e.g. "2027 American Silver Eagle 1 oz coin") and stays editable; once the user edits the name it is no longer rebuilt. Grade, certification, denomination, packaging and size stay in the name (user choice 2026-12-22). |
| P17 | Common bullion list | The product dialog has **Start from a common product** (optional): a built-in, read-only list in `src/core/metal-catalog.ts` of widely traded bullion — American Gold Eagle (1, 1/2, 1/4, 1/10 oz), American Silver Eagle 1 oz, American Gold Buffalo 1 oz, Canadian Gold and Silver Maple Leaf 1 oz, South African Krugerrand 1 oz, British Gold and Silver Britannia 1 oz, Austrian Philharmonic gold 1 oz and silver 1 oz, and generic rounds/bars (1 oz, 10 oz, 100 oz silver; 1 oz, 10 g, 1 kg gold). Picking one fills metal, form, fineness, fine weight, unit, gross weight when published, series, mint and country from the issuers' published specifications; the user still types year, quantity and price, and may change any filled field. Nothing is fetched from a dealer or the network; the list is plain data with a test that every entry's fine weight equals gross weight × fineness within 10^-6 where both are given. |

## Recalled memory

none (recall not run by the planner; `_kit/memory.sh` is not emitted in this clone)

## Success Criteria

- [ ] A fresh book and a v33 book both migrate with the new `metal_products` table; every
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
- No new npm packages or crates. No new migration file: extend 0034 only; keep its header
  style; no REAL columns, no triggers, no `ALTER TABLE` of an existing table.
- Phase 1 behaviour stays (lots, gains, the register, transfer in kind). Phase 2's files are
  edited only where a task below says so, after phase 2's writer is committed; phase 2's
  refresh code (`src/core/price-refresh.ts`, `src/price-quotes.ts`) is read, never edited.
- The user removed the token cap for this feature (2026-12-21 23:52Z); the 5-task limit and
  one evaluation per task still apply.
- fin-app records; it gives no tax or investment advice. The collectible flag is data only.

```yaml
phases:
  align_docs: true
  pull_request: true
  ladder: escalate
  parallel: true
  qa: skip
  trace: planner
```

`qa: skip` because screens are checked by component tests and one browser check in task
04's evaluation. `trace: planner` because the goal adds no destructive, security or infra
surface (records only; no network, no secrets; moves and buys post ordinary transactions).

## Cross-goal dependencies (phases 2 and 3)

Phase 4 shares files with phase 2 (being built) and phase 3 (specified, built before phase
4). Each phase 4 task that writes a shared file waits for the **last** earlier writer of
that file. They are recorded in each task's ownership block as `depends_on_external`
(`investments-live-prices/<task>` for phase 2, `investments-retirement/<task>` for phase 3),
so `depends_on` ids stay inside this goal.

| Shared file | Phase 2 writer | Phase 3 writer | Phase 4 writer | Phase 4 waits for |
|---|---|---|---|---|
| `src-tauri/migrations/0034_investments.sql` | — | `01-schema` | `01-schema` | `investments-retirement/01-schema` |
| `src-tauri/src/db.rs` (`EXPECTED_TABLES`, tests) | — | `01-schema` | `01-schema` | `investments-retirement/01-schema` |
| `src/core/index.ts` | `02-core-refresh` | `02-core-contract`, `03-core-operations` | `02-core-contract`, `03-core-operations` | `investments-retirement/03-core-operations` |
| `src/core/investments.ts` | — (read only) | `03-core-operations` | `03-core-operations` | `investments-retirement/03-core-operations` |
| `src/modules/investments/index.tsx` | — | `04-ui-retirement` | `04-ui-metals` | `investments-retirement/04-ui-retirement` |
| `src/App.css` | — | `04-ui-retirement` | `04-ui-metals` | `investments-retirement/04-ui-retirement` |
| `tests/modules/shell-registry.test.tsx` | — | `04-ui-retirement` | `04-ui-metals` | `investments-retirement/04-ui-retirement` |
| `src/modules/investments/PortfolioPage.tsx` | `03-ui-live-prices` | — | `04-ui-metals` | `investments-live-prices/03-ui-live-prices` |
| `src/help/topics/investments-topics.ts` | `04-flow-help-changelog` | `05-flow-help-changelog` | `05-flow-help-changelog` | `investments-retirement/05-flow-help-changelog` |
| `CHANGELOG.md` (`## [0.32.0]`) | `04-flow-help-changelog` | `05-flow-help-changelog` | `05-flow-help-changelog` | `investments-retirement/05-flow-help-changelog` |
| `tests/help/help-content.test.ts`, `tests/help/help-search.test.ts` (only if pinned) | `04-flow-help-changelog` | `05-flow-help-changelog` | `05-flow-help-changelog` | `investments-retirement/05-flow-help-changelog` |

Read-only uses of earlier phases' files (no ordering needed beyond the producer existing):
task 04 reads phase 2's `src/modules/investments/live-prices.ts` and
`src/core/price-refresh.ts` (`freshnessFor`) and phase 1's `SellDialog.tsx`; phase 3 task
04 is already a dependency of task 04, and phase 2 task 03 precedes it in the table.
Checked and **not** shared: no phase 2 or 3 task writes `src/core/investment-types.ts`,
`src/core/repositories/commodities.ts`, `prices.ts`, `lots.ts`, `investment-accounts.ts`,
`SellDialog.tsx`, `BuyDialog.tsx`, `SecuritiesPage.tsx` (phase 2 writes it; phase 4 does
not), `src/modules/investments/data.ts` or `decimal.ts`; phase 4 writes none of them.
Phase 3's `src/core/retirement.ts` (built before phase 4) calls `holdings()`; P11 changes
only metal-product rows, and task 03 runs phase 3's retirement tests as a regression.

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

Run by the planner on 2026-12-22 with ripgrep at `19839b6`; Phase 3 re-runs them through
`terminal`. Phase 2 and 3 files that do not exist yet are not hits; the cross-goal table
covers them.

- **S1** `rg -n -H 'holdings\(' src --glob '!_memory/**'` — 3 hits
  ```text
  src/core/investments.ts:1997:export async function holdings(
  src/modules/investments/PortfolioCard.tsx:25:        for (const p of await holdings(repos, { asOf: localToday() })) {
  src/modules/investments/PortfolioPage.tsx:89:        const all = list.length === 0 ? [] : await holdings(repos, { asOf: localToday() });
  ```
- **S2** `rg -n -H 'HoldingPosition' src tests --glob '!_memory/**'` — 7 hits
  ```text
  src/modules/investments/PortfolioPage.tsx:12:import { holdings, localToday, type HoldingPosition } from "../../core";
  src/modules/investments/PortfolioPage.tsx:39:function totalsOf(positions: readonly HoldingPosition[]): Totals {
  src/modules/investments/PortfolioPage.tsx:75:  const [positions, setPositions] = useState<HoldingPosition[]>([]);
  src/core/investments.ts:1956:export interface HoldingPosition {
  src/core/investments.ts:2000:): Promise<HoldingPosition[]> {
  src/core/investments.ts:2012:  const out: HoldingPosition[] = [];
  src/core/index.ts:754:  HoldingPosition,
  ```
- **S3** `rg -n -H 'createRepositories\(' src tests/support --glob '!_memory/**'` — 4 hits
  ```text
  tests/support/test-db.ts:203:    repos: createRepositories(db),
  src/book.ts:21:  const repos = createRepositories(db);
  src/core/index.ts:826:export function createRepositories(db: Database): Repositories {
  src/core/README.md:200:const repos = createRepositories(db);
  ```
- **S4** `rg -n -H '0034_investments' src-tauri/src tests --glob '!_memory/**'` — 1 hit
  ```text
  src-tauri/src/db.rs:113:    (34, include_str!("../migrations/0034_investments.sql")),
  ```
- **S5** `rg -n -H '"investments-securities"' src tests --glob '!_memory/**'` — 3 hits
  ```text
  src/modules/investments/index.tsx:16:      id: "investments-securities",
  tests/modules/shell-registry.test.tsx:105:      "investments-securities",
  tests/modules/shell-registry.test.tsx:136:      "investments-securities",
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
| `Repositories` gains `metalProducts` | `tests/support/test-db.ts` | unaffected | test: `tests/core/metal-products.test.ts` |
| `Repositories` gains `metalProducts` | `src/book.ts` | unaffected | test: `tests/book-settings.test.ts` |
| `Repositories` gains `metalProducts` | `src/core/index.ts` | changes | task 02 |
| `Repositories` gains `metalProducts` | `src/core/README.md` | changes | Phase 6 |
| migration 0034 gains `metal_products` | `src-tauri/src/db.rs` | changes | task 01 |
| investments module page list gains `investments-metals` | `src/modules/investments/index.tsx` | changes | task 04 |
| investments module page list gains `investments-metals` | `tests/modules/shell-registry.test.tsx` | changes | task 04 |

## Tasks (dependency order)

| # | Task file | Layer | Depends on | External (phases 2/3) | eval_depth |
|---|-----------|-------|------------|-----------------------|------------|
| 01 | `01-schema.md` | SQLite migration (extend 0034) + Rust/TS schema tests | — | `investments-retirement/01-schema` | full |
| 02 | `02-core-contract.md` | TS core: types, pure metal math, repository, barrel | 01 | `investments-retirement/03-core-operations` | full |
| 03 | `03-core-operations.md` | TS core: products, spot, locations, buy, move, overview, lots, `holdings()` valuation | 02 | `investments-retirement/03-core-operations` | full |
| 04 | `04-ui-metals.md` | React UI: Metals page, dialogs, Portfolio melt label | 03 | `investments-retirement/04-ui-retirement`, `investments-live-prices/03-ui-live-prices` | light |
| 05 | `05-flow-help-changelog.md` | flow test, help topic, CHANGELOG 0.32.0 | 01-04 | `investments-retirement/05-flow-help-changelog` | light |

No Rust command layer: phase 4 adds no IPC (only the migration and its Rust schema test).

Estimated cost: 5 implementer runs + 5 evaluator runs, plus up to one `[structural]`
re-evaluation; about 2.0-2.5M agent tokens. Merge stays the user's call.
