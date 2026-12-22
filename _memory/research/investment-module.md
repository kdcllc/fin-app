---
title: "Investment module: quantities in the ledger, free price services with the user's own keys"
topic: investment-module
date: 2026-12-21
status: ingested
recheck_by: 2027-03-21
shipped_in: []
goals: [investments-foundation]
supersedes: []
memory: []
---

# Investment module: quantities in the ledger, free price services with the user's own keys

## Question

How should fin-app track stocks, ETFs and funds, retirement accounts (401(k), IRA, Roth) and
precious metals on top of today's cents-only double-entry ledger, and where can it get real
prices for free while staying local first and private?

Full plan (user-facing): Claude Doc "fin-app investment module plan", 2026-12-21.
Phase 1 goal and handoff: `docs/investments/phase-1-goal/`.

## What main had (0.30.0, commit 06cc678)

- `splits.amount_cents` only; no quantity, commodity or price (`0009_double_entry_ledger.sql`).
- Account subtype CHECK allows bank, cash, savings, credit_card, loan; ASSET may be NULL.
  Changing it means rebuilding `accounts`, so investment details go in a side table.
- `src/core/statement-ofx.ts` (~line 315) reports `INVSTMTRS` as unparsed.
- `src/core/gnucash-full-import.ts` skips STOCK/MUTUAL (`LEDGER_TYPE_MAP`, ~line 166) and any
  non-book-currency commodity (~line 371); `gnucash_reader.rs` already reads commodities.
- No net worth report. Webview CSP is IPC only, so network calls are Rust commands
  (`reqwest` already used). `keyring` already stores Outlook tokens (`outlook_store.rs`).
- BigInt rounding helper `divRoundHalfAway` in `src/core/invoice-math.ts`.

## Load-bearing conclusions

- **Quantities in the ledger (GnuCash style).** A commodity per security or metal product;
  one holding account per commodity; splits carry a scaled integer `quantity` beside
  `amount_cents`; transactions still balance in cents. Rejected: a separate tracker that
  posts only cash (two records that drift, no GnuCash mapping).
- **Additive schema only** (migration 0034): `commodities`, `investment_accounts`, `prices`,
  `lots`, `lot_assignments`, nullable `accounts.commodity_id` and `splits.quantity`.
- **Money math in BigInt / i128.** quantity (10^6) x price (10^6) passes 2^53 at about
  $9,007 of value and i64 at about $9.2M; round half away from zero once.
- **Realized gains posted, unrealized computed.** A sale posts the lot cost and the gain to
  Income > Investments > Capital Gains (short/long); market value never touches the ledger.
  Cost basis FIFO default, specific lot, average cost for mutual funds. Wash sales later.
- **Retirement** = `investment_accounts.retirement_type` + `tax_treatment`; IRA contributions
  are transfers tagged with a tax year; 401(k) deferrals split the paycheck; match is income.
  Contribution limits live in an editable table, never hard-coded.
- **Metals** = commodity kind metal with metal, form, fineness and fine weight per piece;
  quantity in pieces; melt value = pieces x fine oz x spot; storage location per lot;
  collectible flag for the capital gains report.

## Price services (checked October to December 2026; free tiers change often)

| Service | Covers | Free limit | Key | Terms | Use |
|---|---|---|---|---|---|
| Tiingo | US stocks, ETFs, mutual funds, daily | 50/hour, 1,000/day, 500 symbols/month | free | personal use; user-supplied token needs no licence | primary, securities |
| goldprice.dev | gold, silver, platinum, palladium spot | 5,000/month keyed; keyless 10/min, 100/hour | optional | commercial OK (own site; vendor ranks itself first) | primary, metals; 15-min delay |
| Alpha Vantage | stocks, ETFs; GOLD_SILVER_SPOT / _HISTORY | 25/day | free | not restrictive | fallback for both |
| Finnhub | real-time US quotes | 60/min | free | personal use; candles paid | optional intraday later |
| MetalCharts | four metals + more | ~200/month | free | commercial OK | metals fallback |
| Twelve Data | real-time | 800/day | free | free data may not be displayed | rejected |
| Yahoo chart endpoint | broad | unpublished | none | unofficial | rejected |

Use: a Rust `price_quotes.rs` adapter per provider; keys in the OS keychain per computer;
off until the user enables it; only ticker symbols leave the machine; prices table is the
cache (upsert per commodity/date/source); daily refresh after close for securities, at most
every 15 minutes for metals; budget guard per provider; manual price wins; last known price
with a stale badge when offline; only a computer with the book open for editing fetches.

Sources: cors.dev/guides/free-stock-api, tiingo.com/documentation,
massive.com/compare/massive-vs-tiingo.md, goldprice.dev comparison and plan pages,
metalcharts.org/free-metals-api, xaus.com/api, Alpha Vantage commodities reference.

## Phases

1 foundation and stocks (this goal) · 2 live prices · 3 retirement · 4 metals ·
5 import (OFX investment, brokerage CSV, GnuCash commodities/prices/lots) · 6 reports
(net worth, allocation, performance/XIRR, capital gains).

## Open decisions (confirm at resume)

1. Quantities in the ledger (assumed yes). 2. Tiingo + goldprice.dev, Alpha Vantage fallback,
keys per computer (assumed). 3. Foundation then live prices (assumed). 4. First release leaves
out crypto, options, individual bonds and non-USD securities (assumed).
