# Task 03: Live prices in the Investments screens

## Objective

The user can turn live prices on for this computer, save or clear each provider's key,
see how much of each free tier is used, choose a live price source and quote symbol for
each security or metal, refresh prices from the Portfolio page, and see which prices are
stale. With live prices off, every screen looks and behaves as in phase 1 apart from the
new (off by default) fields.

## Dependencies

- `02-core-refresh` (core exports and the `src/price-quotes.ts` bridge)

```yaml
# --- task ownership contract ---
writes:
  - src/modules/investments/InvestmentsSettingsCard.tsx   # Live prices section
  - src/modules/investments/LivePricesSettings.tsx        # new: switch, keys, usage (rendered by the card)
  - src/modules/investments/SecuritiesPage.tsx            # source + quote symbol on add/edit, freshness, history columns
  - src/modules/investments/PortfolioPage.tsx             # Refresh prices, auto refresh, summary, stale badges
  - src/modules/investments/PortfolioCard.tsx             # stale count
  - src/modules/investments/live-prices.ts                # new: module hook/helpers (useLivePrices, labels, summary text)
  - src/styles/pages/investments.css                      # badge and settings styles (targeted-insertion)
  - tests/investments-live-prices.test.tsx                # new
reads:
  - docs/investments/phase-2-goal/goal.md
  - src/core/price-refresh.ts                             # refreshPrices, priceFreshness, freshnessFor, quoteSettingProblem, defaultQuoteSource, RefreshSummary
  - src/price-quotes.ts                                   # tauriPriceQuotes, wrappers, PriceQuotesError, loadLivePrices/saveLivePrices
  - src/modules/README.md                                 # module rules and ESLint isolation
  - src/modules/investments/data.ts                       # existing helpers (read-only here)
  - src/modules/investments/decimal.ts                    # formatScaled
  - src/components/index.ts                               # Card, Button, Field, InlineAlert, Badge-like components
  - tests/investments-dialogs.test.tsx                    # component-test pattern for this module
  - tests/outlook-connection.test.tsx                     # settings card with a secret input, mocked bridge
  - .claude/rules/typescript-ui.md
  - .claude/rules/tests.md
depends_on: ["02-core-refresh"]
owner: implementer
rewrite_semantics: targeted-insertion    # existing module files; new files whole-file
eval_depth: light   # no later task builds on these screens as an interface
```

## Requirements (exhaustive — the evaluator verifies every item)

### Settings → Investments card
- [ ] When a brokerage exists, the card shows a **Live prices** section
      (`LivePricesSettings`): a switch "Get live prices on this computer" (reads and writes
      `loadLivePrices`/`saveLivePrices`; default off), and one line: "Only the ticker or
      metal symbol is sent. Keys stay in this computer's password store."
- [ ] Per provider (Tiingo, goldprice.dev "key optional", Alpha Vantage "used when the
      others fail"): status "Key saved" / "No key", a password-type input with **Save key**
      (disabled while empty) and **Clear key** (only when saved). After Save the input is
      emptied and the status re-read from `priceQuotesKeyStatus`; the key is never put in
      React state longer than the input needs, never shown, logged or put in a message.
      `invalid_input` shows the rule from the error message.
- [ ] `storeAvailable: false` → keys are disabled with "This computer has no password
      store, so keys can't be saved. goldprice.dev still works without a key."
- [ ] Usage: for each provider, "used X of Y this <label>" per window from
      `priceQuotesUsage`, and "Paused until <local time>" when `blockedUntil` is set.

### Securities and prices page
- [ ] Add and edit get **Live price** (select: Off, Tiingo, goldprice.dev, Alpha Vantage —
      only those `quoteSettingProblem` allows for the chosen kind; default
      `defaultQuoteSource(kind)` only when live prices are on, otherwise Off) and **Quote
      symbol** (text, defaults to the symbol; for metals a select XAU gold, XAG silver,
      XPT platinum, XPD palladium). Save calls `commodities.create/update` with
      `quote_source` and `quote_symbol`; a `quoteSettingProblem` sentence blocks Save and
      shows in the form.
- [ ] The selected security shows its price status: "Live: Tiingo close" / "Live:
      goldprice.dev spot (15 min delayed)" / "Live: Alpha Vantage", and a **Stale** badge
      when `freshnessFor` says stale (only when live prices are on).
- [ ] Price history gains a **Fetched** column (local date-time of `fetched_at`, blank for
      manual) and source labels (Manual, Transaction, Tiingo, goldprice.dev, Alpha Vantage).
- [ ] Entering a manual price works as before and the page says "Manual prices always
      win over live prices for the same date."

### Portfolio page and card
- [ ] When live prices are on: the header gets **Refresh prices** (disabled while a
      refresh runs, label "Refreshing…"); opening the page runs `refreshPrices(repos,
      tauriPriceQuotes, { now: new Date() })` once; while the page stays open it runs again
      every 15 minutes (interval cleared on unmount). After each refresh the holdings
      reload.
- [ ] A summary line after a refresh: "Updated N prices." plus "M could not be updated:
      ABCD (not found), …" (at most five names, then "and K more"), "Rounded to the
      security's price decimals: …" when any `rounded`, and "Nothing was due" when nothing
      ran. Skipped entries with reason `waiting` list as "K will be tried again after
      the next close (securities) or tomorrow (metals): ABCD (not found), …" (same
      five-name limit), so a lasting failure stays visible while it is not retried.
      `stopped.code === "book_read_only"` shows the quiet note "This book is open
      read-only, so prices are not refreshed here." (not an error). `no_key` with nothing
      fetched points to **Settings → Investments**.
- [ ] Each holding row shows the price source label next to the price date and a
      **Stale** badge when stale; holdings with no price still say **No price**.
- [ ] Portfolio card: when live prices are on and any held commodity is stale, one line
      "N prices are out of date". Hidden otherwise.
- [ ] With live prices off: no refresh call, no Refresh button, no badges, no usage calls,
      no key-status calls outside the Settings card.

### General
- [ ] All data access through `src/core` exports and the `src/price-quotes.ts` bridge; no
      `invoke` in module files; no SQL; ESLint isolation for the module stays green.
- [ ] Styles in `src/styles/pages/investments.css` (badge reuses existing tokens).

## Acceptance Criteria

1. Settings: switch on/off persists through the mocked bridge; Save key calls
   `priceQuotesSetKey` with the typed value and clears the input; Clear key calls clear;
   no-store state disables inputs; usage lines render the mocked numbers — verification:
   component test (`npx vitest run tests/investments-live-prices.test.tsx`).
2. Securities: adding a stock with Live price Tiingo stores `quote_source: "tiingo"` and
   the upper-cased quote symbol; a metal offers only goldprice.dev/Alpha Vantage/Off and
   the four metal symbols; Alpha Vantage with XPT is blocked with the core sentence —
   verification: component test.
3. Portfolio: with live prices on and a mocked port returning an invented quote, opening
   the page stores the price and shows the new market value exactly; the summary lists a
   failure; a `book_read_only` stop shows the quiet note; a stale holding shows the badge;
   with live prices off the mocked fetch is never called — verification: component test
   (fake timers for the 15-minute interval).
4. A key typed in the test never appears in the rendered DOM text after Save, nor in any
   `console.*` call (spied) — verification: component test.
5. Existing investments tests unchanged and green; full suite, lint and typecheck green —
   verification: `npm test`, `npm run lint`, `npm run typecheck`.
6. One browser check of Settings → Investments, Securities and Portfolio in a dev build
   with the bridge mocked or live prices off (at most 6 screenshots) — verification:
   screenshot, in this task's evaluation only if the evaluator's browser can reach a dev
   server; otherwise the component tests stand as the screen evidence and the user looks
   at the screens in a dev build.

## Files to Read

- see `reads` above.

## Files to Create / Change

- Exactly the `writes` list above.

## Constraints

- Must: invented tickers, prices and keys (CLAUDE.md rule 6); BigInt/`formatScaled` for
  display; follow existing page, Card, Field and InlineAlert patterns; mock
  `../src/price-quotes` (or `@tauri-apps/api/core`) in tests.
- Must NOT: change core, Rust, the bridge, other modules, `data.ts`/`decimal.ts`/dialogs,
  or add packages; call the network.

## Verification

- Targeted: `npx vitest run tests/investments-live-prices.test.tsx tests/investments-dialogs.test.tsx tests/modules/investments-module.test.tsx`
- Full (rung 3 via `terminal`): `npm test`, `npm run lint`, `npm run typecheck`.
