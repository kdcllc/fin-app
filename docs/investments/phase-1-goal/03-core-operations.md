# Task 03: Core investment operations

## Objective

`src/core/investments.ts` records investment transactions through the existing ledger and
keeps lots correct, and `ledger.ts` enforces quantity rules.

```yaml
writes:
  - src/core/investments.ts
  - src/core/ledger.ts
  - src/core/repositories/ledger.ts
reads:
  - src/core/investment-types.ts
  - src/core/money-math.ts
depends_on: ["02-core-contract"]
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: full   # consumers in task 04
```

## Requirements

- [ ] `createBrokerageAccount` (placeholder ASSET + Cash child + investment_accounts row),
      `addHolding` (child account with commodity_id).
- [ ] Operations: buy, sell (FIFO / specific lots / average for mutual funds), cash
      dividend, interest, reinvested dividend, capital gain distribution, return of
      capital, split/reverse split (quantity only, value 0), fees, transfer in kind.
- [ ] Sale posts proceeds to Cash, lot cost off the holding, gain to Income > Investments >
      Capital Gains > Short-term or Long-term (> 1 year); retirement-treated accounts post
      to a separate retirement gains account.
- [ ] `postTransaction`: a split on a commodity account must carry quantity; others must not.
      Editing or deleting a buy/sell recomputes that account's lot assignments; reconciled
      history rules still apply.
- [ ] `holdings(asOf)`, `marketValue(asOf)`, `unrealizedGain` with BigInt math.
- [ ] Register rows expose quantity and share balance for holding accounts.

## Acceptance Criteria

1. Each operation balances in cents and sets quantities as specified — verification: unit test.
2. FIFO, specific and average basis give hand-computed gains, short vs long term split
   correctly — verification: unit test.
3. Editing an earlier buy changes later realized gains consistently — verification: unit test.
4. Existing ledger tests unchanged and green — verification: `npx vitest run tests/core`.
