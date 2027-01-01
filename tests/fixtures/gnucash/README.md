# GnuCash test fixture book

## What this is

`fixture-book.sql` is a **hand-authored SQL script** that materializes a minimal GnuCash 5.x-shaped SQLite3 book for automated tests. It follows the table layout documented on the [GnuCash SQL wiki](https://wiki.gnucash.org/wiki/SQL) and the fin-app `gnucash-data-model` skill.

The script is applied to an empty SQLite database at test time (see `gnucash_reader.rs` test helpers). No compressed XML, no real user books, and no GnuCash GUI are involved.

## How it was derived

- Schema tables: `versions`, `commodities`, `books`, `accounts`, `transactions`, `splits`, `slots` (empty), `gnclock` (empty).
- `post_date` values in `fixture-book.sql` use the **legacy `YYYYMMDDHHMMSS`** form with neutral time **`105900`**, kept on purpose. GnuCash >= 2.7/3.0 SQLite books actually store **`YYYY-MM-DD HH:MM:SS`** (as `full-book.sql` does); the reader accepts both.
- Account tree: ROOT → Assets:Checking (BANK, `"Checking …9002"`), Liabilities:Visa (CREDIT), Expenses:Utilities:Electric, Expenses:Groceries, Income:Salary; plus a hidden `ROOT-template` branch with a template account excluded by the reader.
- **13 balanced transactions** span January and February 2026, including edge amounts **$10,673.91** and **$0.01**, and one transaction with an **inexact rational** (`1/3`) to exercise the `errors` path.

## Whole-book import fixtures (`gnucash-full-import`)

Three files describe the **same** placeholder book (22 accounts incl. the root, 15 non-template transactions, 1 price, 1 scheduled transaction, 1 budget):

- `full-book.sql` - GnuCash 5.x-shaped SQLite book (`YYYY-MM-DD HH:MM:SS` dates, `Root Account` / `Template Root` without a commodity, namespace `CURRENCY`, nullable `hidden`/`placeholder`). Scenarios: multi-split transactions, memos/actions, reconcile states `n y c f v`, a EUR transaction, a stock account (scu 10000), a non-standard-scu account with a cross-scale quantity, an inexact `1/3` rational (skipped), a template account/transaction, a scheduled transaction, a budget and a price.
- `full-book-output.json` - the full golden `GnucashBook` (including the additive investment fields and the `prices` list) the SQLite reader produces for `full-book.sql` (`format` `sqlite`). Regenerate with `UPDATE_GOLDEN=1 cargo test full_book_matches_golden`.
- `full-book.gnucash.xml` - the same book in GnuCash XML form (uncompressed in the repo; tests gzip a temp copy), modelled on what GnuCash 4.8 writes: `gnc:count-data`, `gnc:commodity` definitions incl. the `template` space, `gnc:pricedb`, `gnc:template-transactions`, `trn:date-entered`, a `trn:slots` frame with a nested `gdate`, `split:quantity` on every split, an `act:slots` frame (`import-map-bayes`) whose nested keys deliberately repeat `placeholder`/`hidden`, `&amp;` entities (budget description, commodity name), omitted empty memo/action/num elements. The XML reader must produce the golden JSON with `format` `xml` / `xml-gzip`. It opens in GnuCash 4.8 read-only (checked with the Python bindings on a scratch copy).

All three use **placeholder data only** (names, last-4s, GUIDs) - never real bill or account data.

## Investment import fixtures (task 04)

- `investments-book.sql` / `investments-book.gnucash.xml` - the same invented book in SQLite and XML form: Assets:Brokerage (placeholder) with Cash (BANK), ACME and BOLT (STOCK), FAKEX (MUTUAL) and EURX (STOCK, traded in EUR); Checking, Dividends, Brokerage Fees, Opening Balances. Scenarios: buys (one from Checking, one with a commission), a sell, a dividend to brokerage cash, a dividend to Checking, a reinvested dividend, a 2-for-1 split, a EUR purchase (listed as unparsed), and 3 USD prices. Fake CUSIPs (`ZZ0000…`), names and GUIDs only; the Rust tests prove both files read to the same book.
- `investments-book-output.json` - the `GnucashBook` the Rust `read_book_sqlite` returns for `investments-book.sql` (E14). The TypeScript investment-import tests load it through `tests/support/gnucash-investments-golden.ts` instead of re-implementing the reader. Regenerate it after a reader change by serializing `read_book_sqlite(&build_investments_book())` the way `full_book_matches_golden` does (`serde_json::to_string_pretty` plus a newline).

## Writer tests (`gnucash_writer.rs`)

The copy-and-swap writer tests build a temp SQLite book from `full-book.sql` and push two invented transactions into it (a 2-split one with $10,673.91 and a 3-split one with a $0.01 split, on the invented Checking, Groceries and Electric accounts). They check the written book through `gnucash_read_book`, compare a row-dump hash of every other table before and after, and cover each refusal (locked, unknown schema, XML/gzip, invalid payload, changed during push, verify failure, rename failure) by hashing the original. Never point them at a real book.

## Schema-version pin

The reader accepts a book only when the `versions` table has:

| `table_name`     | `table_version` | Role                                      |
|------------------|-----------------|-------------------------------------------|
| `Gnucash-Resave` | **19920**       | Compatibility gate (`SUPPORTED_GNUCASH_RESAVE`) |
| `Gnucash`        | 5000000         | Display-only `schemaVersion` on probe `ok` |

Any other `Gnucash-Resave` value → probe `unknown-schema`.

## Never use real books

Tests **must** build temp sqlite3 files from this fixture only. Never point tests at a user's real GnuCash book, live xlsx, or fin-app database.
