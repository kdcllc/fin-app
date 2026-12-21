# Task 04: Investments module UI

## Objective

An Investments module shows a Portfolio page and lets the user add a brokerage account,
add securities with manual prices, and record transactions through dialogs.

```yaml
writes:
  - src/modules/investments/**
  - src/modules/installed.ts
  - src/pages/register/**          # Shares, Price, Share balance columns only
  - src/styles/pages/investments.css
  - src/App.css                    # one @import line
  - src/help/topics/investments.*
reads:
  - src/modules/README.md
  - src/core/investments.ts
depends_on: ["03-core-operations"]
owner: implementer
rewrite_semantics: targeted-insertion
eval_depth: full
```

## Requirements

- [ ] Module per `src/modules/README.md`; active when an investment account exists, with a
      Settings card linking setup otherwise.
- [ ] Pages: Portfolio (holdings, cost basis, last price with as-of date, market value,
      unrealized gain); Securities and prices (add security, enter manual price, history).
- [ ] Dialogs: Buy, Sell (lot picker, FIFO preselected), Dividend/Reinvest, Split, Fee,
      Transfer in kind. Nothing is saved until the user confirms.
- [ ] Register columns for holding accounts; dashboard card with portfolio value.
- [ ] Help topic. Pinned module-list tests updated (`tests/modules/*`).

## Acceptance Criteria

1. Recording a buy and a sale from the dialogs updates Portfolio and register — verification:
   component test + one browser check (max 6 screenshots).
2. Books without investments show no new page and unchanged register — verification: test.
