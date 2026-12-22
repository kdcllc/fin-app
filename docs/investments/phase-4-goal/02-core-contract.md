# Task 02: Metals core contract (types, exact metal math, repository)

## Objective

`src/core` gains the frozen types and pure arithmetic of phase 4 and the data access for
`metal_products`: the metal, form, unit and value-by lists; spot symbols; exact fineness
parsing; fine weight from gross weight; fine troy ounces as an exact fraction (grams through
the exact 31.1034768 g definition); melt value in cents with one rounding, half away from
zero; premium and premium percent. A `metalProducts` repository joins `Repositories`, and
every public name is exported from the barrel. Operations, valuation and views come in
task 03.

## Dependencies

- `01-schema` (table, columns, CHECK lists)
- **External (phase 3):** `investments-retirement` task `03-core-operations` must be
  committed first: it is the last earlier writer of `src/core/index.ts` (goal.md,
  Cross-goal dependencies). Add to its finished `Repositories` and export blocks.

```yaml
# --- task ownership contract ---
writes:
  - src/core/metal-types.ts                      # new: lists, row/input types, spot symbols, scales
  - src/core/metal-math.ts                       # new: pure BigInt math (no repos, no SQL)
  - src/core/repositories/metal-products.ts      # new
  - src/core/index.ts                            # Repositories member, wiring in createRepositories, barrel exports (targeted-insertion)
  - tests/core/metal-math.test.ts                # new
  - tests/core/metal-products.test.ts            # new
reads:
  - docs/investments/phase-4-goal/goal.md        # Q&A rows 1-2, 8, P1-P5, P10, P14
  - src-tauri/migrations/0034_investments.sql    # section 9 (task 01)
  - src/core/investment-types.ts                 # Commodity, list-constant style, DEFAULT_*_SCALE
  - src/core/retirement-types.ts                 # phase 3's newest list-constant style
  - src/core/repositories/commodities.ts         # repo style, ValidationError messages
  - src/core/repositories/investment-accounts.ts # upsert style (set)
  - src/core/money-math.ts                       # divRoundHalfAway, valueCents (range checks)
  - src/core/errors.ts                           # ValidationError, ForeignKeyViolationError, mapSqliteError
  - src/core/db.ts                               # Database
  - src/core/index.ts                            # name-collision rules, existing export blocks
  - tests/core/investment-repositories.test.ts   # test style
  - tests/support/test-db.ts
  - .claude/rules/typescript-ui.md
  - .claude/rules/tests.md
depends_on: ["01-schema"]
depends_on_external: ["investments-retirement/03-core-operations"]
owner: implementer
rewrite_semantics: whole-file          # new files; src/core/index.ts: targeted-insertion
eval_depth: full   # contract task: task 03 (operations), 04 (UI) and 05 (flow test) consume these exports
```

## Requirements (exhaustive — the evaluator verifies every item)

### `src/core/metal-types.ts` (types and constants only)
- [ ] `Metal = "gold" | "silver" | "platinum" | "palladium"` and `METALS` in that order;
      `MetalForm = "coin" | "bar" | "round" | "other"` and `METAL_FORMS`;
      `WeightUnit = "troy_oz" | "gram"` and `WEIGHT_UNITS`; `MetalValueBy = "melt" | "price"`
      and `METAL_VALUE_BY`. Each list equals the migration's CHECK list, in order (a test
      reads the migration text and compares).
- [ ] `SPOT_SYMBOLS: Readonly<Record<Metal, "XAU" | "XAG" | "XPT" | "XPD">>` (gold XAU,
      silver XAG, platinum XPT, palladium XPD) and `metalOfSpotSymbol(symbol: string | null): Metal | null`
      (case-insensitive, trimmed; null for anything else).
- [ ] `WEIGHT_SCALE = 1_000_000`, `FINENESS_SCALE = 1_000_000` (ppm).
- [ ] `MetalProduct { commodity_id; metal: Metal; form: MetalForm; fineness_ppm; weight_unit: WeightUnit; fine_weight; gross_weight: number | null; value_by: MetalValueBy; series: string | null; mint: string | null; country: string | null; year: number | null }` (revised 2026-12-22, P16: the repository trims text, turns empty into null, refuses > 100 characters and a year outside 1000–9999 with a ValidationError).
- [ ] (revised 2026-12-22, P17) `src/core/metal-catalog.ts`: `METAL_CATALOG: readonly MetalCatalogEntry[]` (id, label, metal, form, fineness_ppm, weight_unit, fine_weight, gross_weight | null, series, mint, country) and `defaultProductName({ year, series, fine_weight, weight_unit, form })`; add both paths to this task's writes in the plan check.
      (mirrors the columns) and `MetalProductInput` (same minus `commodity_id`;
      `gross_weight` and `value_by` optional, defaults null and `"melt"`).
- [ ] `Fraction { num: bigint; den: bigint }` (den > 0) for exact ounces.

### `src/core/metal-math.ts` (pure; imports only `money-math` and `metal-types`)
- [ ] `TROY_OUNCE_GRAMS = { num: 311034768n, den: 10000000n }` (31.1034768 g exactly, the
      international troy ounce), with a comment citing that definition. This is the only
      place in `src/` where `311034768` appears (criteria-evidence).
- [ ] `parseFineness(text: string): number` → ppm, exact, never rounded. Plain decimals
      only (trimmed; no `%`, no exponent, no sign). A value `0 < x ≤ 1` is a fraction with at
      most 6 decimals (`"0.9999"`→999900, `".999"`→999000, `"1"`→1000000,
      `"0.99999"`→999990); `100 ≤ x ≤ 1000` is parts per thousand with at most 3 decimals
      (`"999.9"`→999900, `"916.7"`→916700, `"999"`→999000, `"999.95"`→999950,
      `"1000"`→1000000). Everything else throws `ValidationError` with a plain sentence:
      `"0"`, `"1.5"`, `"50"`, `"1000.1"`, `"0.9999999"` (7 decimals), `"999.9999"`, `"-0.9"`,
      `"9e-1"`, `""`, `"abc"`. Digits are read with BigInt; no `Number()` of the text.
- [ ] `formatFineness(ppm: number): string` → decimal fraction, trailing zeros trimmed to at
      least 3 decimals: 999900→`"0.9999"`, 916700→`"0.9167"`, 999000→`"0.999"`,
      1000000→`"1.000"`, 999990→`"0.99999"`.
- [ ] `fineFromGross(grossWeight: number, finenessPpm: number): { fine: number; rounded: boolean }`
      = round_half_away(gross × ppm / 10^6) in BigInt; `rounded` when a remainder was
      dropped; throws `ValidationError` when the result is 0. Example: 1090900 × 916700 →
      1000028, rounded; 1000000000 × 999900 → 999900000, not rounded.
- [ ] `fineOunces(quantity: number, quantityScale: number, product: Pick<MetalProduct, "weight_unit" | "fine_weight">): Fraction`
      — troy_oz: `q·w / (Sq·10^6)`; gram: `q·w·10^7 / (Sq·10^6·311034768)`; reduced by gcd;
      `quantity` may be 0 or negative (a sale) and keeps its sign in `num`.
- [ ] `addFractions(...fs: Fraction[]): Fraction` (reduced; empty → `{0n, 1n}`);
      `roundFraction(f: Fraction, scale: bigint): bigint` = round_half_away(f × scale);
      `formatOunces(f: Fraction, digits = 4): string` (rounded once, half away, trailing
      zeros kept to `digits`, thousands separators like `formatScaled`).
- [ ] `meltValueCents(quantity, quantityScale, product, spotPrice: number, spotPriceScale: number): number`
      = round_half_away(fineOunces.num × spotPrice × 100 / (fineOunces.den × spotPriceScale)),
      computed in one BigInt division (one rounding); throws `RangeError` like
      `valueCents` when an input is not a safe integer, a scale is not positive, or the
      result is outside the safe-integer range.
- [ ] `premiumOf(costCents: number, meltCents: number): { premiumCents: number; premiumBp: number | null }`
      — `premiumCents = cost − melt` (may be negative); `premiumBp` =
      round_half_away(premium × 10000 / melt), null when melt is 0.
- [ ] No `parseFloat`, `toFixed`, `Math.round/floor/ceil/pow` anywhere in the file
      (criteria-evidence). `Number(...)` only on a BigInt result after a range check.

### `src/core/repositories/metal-products.ts`
- [ ] `MetalProductsRepo`: `get(commodityId): Promise<MetalProduct | null>`;
      `list(): Promise<MetalProduct[]>` (by `commodity_id`);
      `set(commodityId, input: MetalProductInput): Promise<MetalProduct>` (insert or replace
      the row, `INSERT … ON CONFLICT(commodity_id) DO UPDATE`).
- [ ] `set` validates, with `ValidationError` sentences: the commodity exists
      (`ForeignKeyViolationError` otherwise), has kind `metal`, its symbol is not a spot
      symbol (`metalOfSpotSymbol` is null) and its `quote_source` is `none` ("A metal
      product is valued from spot; its quote source must be None."); enums are in the lists;
      `fineness_ppm` is a safe integer 1-1,000,000; `fine_weight` a safe integer > 0;
      `gross_weight` null or a safe integer ≥ `fine_weight`. The SELECT and the upsert run
      in one `db.transaction`.
- [ ] Wired as `metalProducts` in `Repositories` and `createRepositories` (also inside
      `withTransaction`, as the other investment repos are).

### Barrel `src/core/index.ts`
- [ ] Exports every public name of the three new files (types with `export type`),
      `MetalProductsRepo` as a type, without colliding with an existing export (the
      name-collision test stays green). Phase 2 and 3 export blocks are untouched.

### Tests
- [ ] `tests/core/metal-math.test.ts`: every example above, plus hand-computed melts:
      3 pieces of a 1 troy oz product at spot 2,345.678901 (price 2345678901, scale
      1,000,000) → 703704 cents; a 1,000 g bar (w = 1000000000, gram) at spot 30 → 96452;
      a 50 g bar at 2,345.678901 → 377077; a 0.1 oz product at spot 0.05 → exactly half a
      cent → 1 (half away from zero) and −1 piece → −1; fine ounces of the 1,000 g bar
      `formatOunces` → `"32.1507"`, of 3 × 1 oz + one 50 g bar summed with `addFractions` →
      `"4.6075"`; `fineOunces` of a 311.034768 g piece (w = 311034768, gram) is exactly
      `{ num: 10n, den: 1n }` (10 troy oz), and of a 31.103477 g piece (w = 31103477) is a
      fraction ≠ 1 (grams are never assumed to round-trip); `premiumOf(39500, 31235)` →
      `{ 8265, 2646 }`; a product with `quantity_scale` 1,000,000 gives the same melt as
      scale 1 for the same pieces; a melt above `Number.MAX_SAFE_INTEGER` throws
      `RangeError`. The lists equal the CHECK lists read from the migration file.
- [ ] `tests/core/metal-products.test.ts` on `openTestDb()`: set/get/list round trip with
      invented products ("Sample Gold Coin 1 oz", "Sample Silver Bar 100 g"); upsert keeps
      one row; every validation above refuses with its message (kind `stock`, symbol `XAU`,
      quote source `tiingo`, fineness 0, gross < fine, unknown commodity); deleting the
      commodity removes the row; `withTransaction` rolls back a set on a later throw.

## Acceptance Criteria

1. Math examples and hand-computed values — verification: unit test
   (`npx vitest run tests/core/metal-math.test.ts`).
2. Repository behaviour — verification: unit test
   (`npx vitest run tests/core/metal-products.test.ts`).
3. No float parsing or float rounding in the new core files — verification: command output
   `grep -nE "parseFloat|toFixed|Math\.(round|floor|ceil|pow)" src/core/metal-math.ts src/core/metal-types.ts src/core/repositories/metal-products.ts`
   prints nothing (exit 1). Not runnable before this task; the true positive on a scratch
   file is recorded in `docs/investments/phase-4-goal/criteria-evidence.md`, and the
   evaluator records the true negative on the finished files.
4. One source for the troy-ounce constant — verification: command output
   `rg -l '311034768' src` prints exactly `src/core/metal-math.ts`; true positive (a second
   file) and the current-tree output recorded in criteria-evidence.md.
5. Barrel collision test, typecheck, lint and full suite green — verification: `npm test`,
   `npm run lint`, `npm run typecheck`.

## Files to Read

- see `reads` above.

## Files to Create / Change

- `src/core/metal-types.ts`, `src/core/metal-math.ts`,
  `src/core/repositories/metal-products.ts`, `tests/core/metal-math.test.ts`,
  `tests/core/metal-products.test.ts` — new.
- `src/core/index.ts` — `Repositories` member, wiring and exports only.

## Constraints

- Must: BigInt for every product and ratio; invented values (CLAUDE.md rule 6); SQL only in
  the repository.
- Must NOT: change `investments.ts`, `investment-types.ts`, the commodities/prices/lots
  repos, any phase 2 or 3 file other than the additive edits to `index.ts`, or any UI file.

## Verification

- Targeted: `npx vitest run tests/core/metal-math.test.ts tests/core/metal-products.test.ts tests/core/investment-repositories.test.ts`
- Full (rung 3 via `terminal`): `npm test`, `npm run lint`, `npm run typecheck`.
