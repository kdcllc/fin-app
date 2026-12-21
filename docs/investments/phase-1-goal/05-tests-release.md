# Task 05: Remaining dialogs, editing every kind, help, end-to-end test, release 0.31.0

Main is still 0.30.0 (checked 2026-12-21 23:03 UTC), so phase 1 ships as 0.31.0. Re-check
main right before the bump.

Split into two parallel parts with disjoint write fences; the orchestrator writes the
CHANGELOG section and bumps the version inline after both land (CLAUDE.md rule 9).

## Part A — dialogs and editing (implementer)

```yaml
writes:
  - src/core/investments.ts            # additive only: investmentInputOf, replaceInvestmentTransaction
  - src/core/index.ts                  # barrel exports for the two additions
  - src/modules/investments/**         # new dialogs, edit routing, Portfolio buttons, SellDialog label
  - src/styles/pages/investments.css
  - tests/core/investments-edit.test.ts
  - tests/investments-dialogs.test.tsx
depends_on: ["04-ui-module"]
owner: implementer
eval_depth: full
```

- [ ] Dialogs, following `BuyDialog`/`SellDialog` patterns and `decimal.ts`: Dividend,
      Interest, Reinvested dividend, Capital gain distribution (short/long), Return of
      capital, Split (ratio "new for old", e.g. 2 for 1, converted to the quantity change),
      Fee, Transfer in kind (to another brokerage). Portfolio gets these buttons (a "More"
      menu is fine); holding detail offers the ones that apply to a holding.
- [ ] Core helper `investmentInputOf(repos, transactionId)` returns `{ kind, input }` for any
      investment transaction (classifying the stored splits the way `rebuildLots` does and
      reading income/fee account names), or throws `ValidationError` for an unknown shape.
      `replaceInvestmentTransaction(repos, transactionId, kind, input)` deletes the old
      transaction and records the new one inside one `repos.withTransaction`, so lots and
      later gains are rebuilt; reconciled rules still apply. Additive only; existing
      functions unchanged.
- [ ] Edit works for every kind from holding detail and from the register: the dialog opens
      prefilled from `investmentInputOf` and saves through `replaceInvestmentTransaction`.
      The "delete and record again" note goes away.
- [ ] SellDialog: the default choice is labelled by the account's method ("Oldest first
      (FIFO)" or "Average cost"); specific lots stay available.

Acceptance: round-trip test per kind (record → `investmentInputOf` → equal input); editing a
dividend amount and a split ratio updates balances and lots; one component test per new
dialog saving exact values; full suite, lint and typecheck green.

## Part B — help and end-to-end flow (implementer)

```yaml
writes:
  - src/help/topics/investments.ts
  - src/help/topics/index.ts
  - src/help/types.ts                  # add "investments" to HELP_TOPIC_IDS, section "Books"
  - tests/help/*.test.ts*              # only if a pinned count must change
  - tests/core/investments-flow.test.ts
depends_on: ["04-ui-module"]
owner: implementer
eval_depth: light
```

- [ ] Help topic "Investments": set up a brokerage account, add securities and prices,
      record trades, how lots and cost basis work (FIFO, chosen lots, average for mutual
      funds; short vs long term by the one-year anniversary), what is not in this release
      (live prices, retirement views, metals details, import, reports).
- [ ] Flow test on a real in-memory book: open at version 33 with invented rows, upgrade
      to 34, create a brokerage, buy twice, reinvest a dividend, split 2 for 1, sell part,
      then check lots, realized gains (short and long), holdings and market value against
      hand-computed numbers.

## Release (orchestrator, inline)

- [ ] Version 0.31.0 in package.json, package-lock.json, src-tauri/Cargo.toml,
      src-tauri/Cargo.lock and src-tauri/tauri.conf.json; CHANGELOG `## [0.31.0] - <date>`
      section in the existing format, with the shared-book upgrade note.
