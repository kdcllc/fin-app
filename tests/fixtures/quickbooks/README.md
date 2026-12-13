# QuickBooks import fixtures (goal quickbooks-import)

All data here is **invented**: the company "Cedar Lane Bakery", its customers, vendors,
accounts, amounts, dates and e-mail addresses (`.example` domain) are made up. No real
QuickBooks file or report was used. Parsed by `src/core/quickbooks-parse.ts`; golden
assertions live in `tests/core/quickbooks-parse.test.ts`.

## Files and the QuickBooks screen each imitates

| File | Edition | Imitates |
|------|---------|----------|
| `qbd-lists.iif` | Desktop | File > Utilities > Export > Lists to IIF Files (Chart of Accounts, plus Customer and Vendor lists): `!ACCNT` with 20 accounts (one hidden, `HIDDEN` = `Y`), `!CUST` (2 rows), `!VEND` (1 row). `REFNUM`/`TIMESTAMP` hold values and are reported as not imported. |
| `qbd-transactions.iif` | Desktop | An IIF transaction export: `!TRNS/!SPL/!ENDTRNS` with 3 balanced transactions (TRNSID 101, no TRNSID, TRNSID 103 whose block is missing `ENDTRNS`), 1 unbalanced transaction (900 cents) and 1 stray `SPL` after the last block. |
| `qbd-account-listing.csv` | Desktop | Reports > List > Account Listing, exported to CSV: title rows, leading blank column, `Account, Type, Balance Total, Description, Accnt. #, Tax Line` (Tax Line empty), basis footer. |
| `qbd-journal.csv` | Desktop | Reports > Accountant & Taxes > Journal, exported to CSV: title rows, leading blank column, `Trans #` and an empty `Adj` column, per-transaction total rows, `TOTAL` row, basis footer. Six transactions: 1–3 as in the IIF, 4 a 4-line split with a `(1,234.56)` debit, 5 unbalanced by 900 cents, 6 with a total row that does not match its lines; one out-of-place line after `TOTAL`. Accounts appear in the `10100 · Checking` form (account numbers on). |
| `qbo-account-list.csv` | Online | Reports > Account List, exported to CSV: `Account, Type, Detail Type, Description, Balance, Tax Line` with `$` amounts; Tax Line holds values (reported as not imported). |
| `qbo-journal.csv` | Online | Reports > Journal, exported to CSV: `Date, Transaction Type, Num, Name, Memo/Description, Account, Class, Debit, Credit` with `$` and thousands separators, per-transaction total rows, `TOTAL`, basis footer. Six transactions, two of them byte-identical on 01/15/2026 (keys `h:…` and `h:…#2`); `Class` holds values on 3 rows (reported as not imported). |
| `qbo-workbook.json` | Online | The same two reports exported to Excel, as the `TrackerWorkbook` the xlsx reader returns: sheets `Account List` and `Journal` mirror the QBO CSVs row for row (money as `kind: "number"`, dates as `kind: "date"` with `isoDate` and the Excel serial as text), plus an unrelated `Customers` sheet that must come back unrecognized. |

## Consistency rules (task 06 relies on them)

- Every account used in `qbd-journal.csv` and `qbd-transactions.iif` is defined in
  `qbd-lists.iif` and in `qbd-account-listing.csv`; every account used in
  `qbo-journal.csv` is defined in `qbo-account-list.csv`.
- The balanced transactions of `qbd-transactions.iif` are exactly the first 3
  transactions of `qbd-journal.csv` (same dates, accounts and amounts). Their keys differ
  (`trn:101`, a content key, `trn:103` versus `trn:1`–`trn:3`), so reading both in one
  parse does not trip the repeated-key rule.
- The balance-sheet balances in each list file (IIF `OBAMOUNT`, converted to the normal
  side; report `Balance` / `Balance Total`) equal the normal-side end balances of the
  importable (balanced) transactions of the matching journal. Balances are each account's
  own balance (no sub-account roll-up; the Savings sub-account holds 0). The only balanced
  `qbd-journal.csv` transaction beyond the first 3 (Trans # 4) touches income-statement
  accounts only, so the Desktop list balances hold for both `qbd-journal.csv` and
  `qbd-transactions.iif`. Income-statement accounts carry no balance.
- `qbd-journal.csv` shows at least 2 accounts in the `10100 · Checking` form.
- The `fixture consistency` tests in `tests/core/quickbooks-parse.test.ts` check these rules.
