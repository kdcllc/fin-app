# Task 02: Core contract — investment types, money math, repositories

## Objective

Typed access to the new tables exists in `src/core`, and one shared BigInt helper does all
quantity x price math, so tasks 03 and 04 build against a frozen interface.

```yaml
writes:
  - src/core/investment-types.ts
  - src/core/money-math.ts
  - src/core/invoice-math.ts
  - src/core/repositories/commodities.ts
  - src/core/repositories/prices.ts
  - src/core/repositories/lots.ts
  - src/core/repositories/investment-accounts.ts
  - src/core/index.ts
reads:
  - src-tauri/migrations/0034_investments.sql
  - src/core/repositories/ledger.ts
  - src/core/README.md
depends_on: ["01-schema"]
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: full   # contract task
```

## Requirements

- [ ] Types: `Commodity`, `CommodityKind`, `InvestmentAccount`, `TaxTreatment`,
      `RetirementType`, `CostBasisMethod`, `Price`, `PriceSource`, `Lot`, `LotAssignment`.
- [ ] `money-math.ts`: `divRoundHalfAway` moved here (invoice-math re-exports or imports it,
      behaviour unchanged); `valueCents(quantity, quantityScale, price, priceScale)` in BigInt.
- [ ] Repositories with list/get/create/update/archive for commodities; get/set for
      investment account details (rejects retirement_type on non-retirement kinds);
      prices `upsert` (ON CONFLICT DO UPDATE), `latest(commodityId, asOf)` preferring manual
      on the same date; lots and assignments CRUD by account.
- [ ] Wired into `Repositories` / `createRepositories` in `src/core/index.ts`.

## Acceptance Criteria

1. Repositories round-trip each type on the test DB — verification: unit test.
2. `valueCents` matches hand-computed cases incl. > 2^53 intermediates — verification: unit test.
3. Invoice math tests unchanged and green — verification: `npx vitest run tests/core/invoice*`.
