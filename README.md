# fin-app

**Your money, on your own computer.** fin-app is a free, open-source desktop app for
tracking household and small-business finances. It keeps a proper double-entry ledger,
imports your bank and card statements, reconciles them, and turns the results into
reports, with every byte stored on your machine. There is no account to create, no cloud
and no subscription.

It started as a replacement for a yearly Excel bill-pay workbook, and it reads and maps
GnuCash books and imports QuickBooks Online and QuickBooks Desktop exports, so you can
bring your history with you.

[**Website**](https://kdcllc.github.io/fin-app/) ·
[**Download the latest release**](https://github.com/kdcllc/fin-app/releases/latest) ·
[Changelog](CHANGELOG.md) ·
[Quick start](#quick-start) · [Switching from QuickBooks](#switching-from-quickbooks) ·
[Feature reference](#feature-reference) · [Build from source](#development-environment)

![The Accounts page in fin-app](site/screenshots/accounts.png)

## Who it's for

- **People leaving a spreadsheet** who want categories, payees and multi-year reports
  without retyping formulas every January.
- **GnuCash users** who want a friendlier register, statement import and reconcile flow
  while keeping their GnuCash book.
- **QuickBooks users** who want to bring their chart of accounts and history from
  QuickBooks Online or QuickBooks Desktop into a book on their own computer.
- **Freelancers and small businesses** who need invoices, estimates, time tracking and
  receivables next to their personal books.
- **Anyone who wants their financial data private**: the optional AI assistant runs only
  on a local [Ollama](https://ollama.com) model, never a cloud service.

## What you can do

| Area             | Highlights                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Ledger**       | Double-entry accounts, a GnuCash-style register with splits, running balances and cleared/reconciled marks, and a Search page that finds any transaction                                                                                                                                                                                       |
| **Import**       | One Import page for OFX, QFX, CSV and PDF statements (with OCR for scans), Excel workbooks, QuickBooks exports and GnuCash books: match payees you already have, review every line, skip duplicates, plus a per-account Statements panel that stores statement files by month                                                                  |
| **Export**       | Export page under Data: GnuCash QIF, QuickBooks IIF (with Business customers) and Online CSV, and TurboTax TXF, for a date range and the accounts you choose                                                                                                                                                                                   |
| **Reconcile**    | Tick transactions against a statement until the difference is $0.00, with a full history, and attach the statement file to keep it                                                                                                                                                                                                             |
| **Data brokers** | Optional module: family list, broker list, letters sent from your Outlook, replies sorted for you, follow-ups you approve, opt-in sightings and an import                                                                                                                                                                                      |
| **Investments**  | Optional module: brokerages with holdings, lots and gains, prices, retirement contributions, metals, investment import from OFX, CSV or a GnuCash book, and capital gains, net worth, allocation and return reports                                                                                                                            |
| **Reports**      | Spending by category, payee, account and year, plus trends over time                                                                                                                                                                                                                                                                           |
| **Business**     | Invoices (PDF and XLSX), estimates, recurring invoices, time log, deposit matching, receivables, a receipt library that lists expenses still missing a receipt, and profit & loss, expense, tax and 1099 reports                                                                                                                               |
| **Ask**          | Chat with a local AI model about your book and files you attach, or ask how to do something in fin-app; it can create accounts, add payments, deposits and transfers, record bill payments and receipts and donate invoices, and any change waits for your approval, and, with an embed model set, search your stored statements and cite them |
| **Help**         | A searchable, offline Help page: getting started, every import (including investments), your books, Ask and the Business module                                                                                                                                                                                                                |
| **Safety**       | Automatic timestamped backups, restore, and an optional shared book on a network drive                                                                                                                                                                                                                                                         |

## Download and install

Installers for each release are on the
[Releases page](https://github.com/kdcllc/fin-app/releases/latest). Pick the file for
your system:

| System                    | File to download                                                             |
| ------------------------- | ---------------------------------------------------------------------------- |
| **Windows 10/11**         | `fin-app_<version>_x64-setup.exe` (or the `.msi`)                            |
| **macOS (Apple Silicon)** | `fin-app_<version>_aarch64.dmg`                                              |
| **Linux**                 | `.AppImage` (any distro), `.deb` (Debian/Ubuntu) or `.rpm` (Fedora/openSUSE) |

The installers are not signed with a Windows or Apple certificate, so the first launch
shows a warning:

- **Windows:** on "Windows protected your PC", click **More info**, then **Run anyway**.
- **macOS:** right-click the app, choose **Open**, then confirm **Open**.

After that, fin-app updates itself: Settings → Updates checks for new versions, and every update
is signature-checked before it installs. Details are in
[docs/RELEASING.md](docs/RELEASING.md).

## Quick start

1. **Pick a folder for your book.** On first run, fin-app asks where to keep your book, a
   single file that holds all your data. Choose a folder that is easy to back up, such as
   Documents. If a book is already there it opens as is, and **Open a shared book…** uses
   a network folder instead.
2. **Set up accounts.** On the **Accounts** page, add your bank, card and loan accounts
   and set their opening balances. Coming from GnuCash? Open **Import**, choose your book
   and use **Full import** instead. Coming from QuickBooks? Open **Import** and choose your
   exported files (see [Switching from QuickBooks](#switching-from-quickbooks)).
3. **Import a statement.** Open **Import**, use the **Bank or card statement** card, pick the
   account and choose **Import transactions**, pick an OFX, QFX, CSV or PDF file from your bank,
   review the lines, and commit them. (**Store statement only** keeps the file in the account's
   statements without importing or reviewing any lines.)
4. **Reconcile.** Open **Reconcile** for that account, enter the statement's ending
   balance, and tick transactions until the difference is $0.00.
5. **See where it went.** Open **Reports** for spending by category, payee and month.

Stuck at any step? Open **Help** in the sidebar, or use the **Help** button on an import
screen. While your book has no transactions, the Dashboard shows a **Start here** card with the ways to
begin and a link to the getting started guide. **Customize** on the Dashboard lets you show, hide, resize and
move its cards: drag a card's bar onto the left or right half of another card to place it before or after
that card, or use its **Move left / right / up / down** buttons from the keyboard.

Optional: install [Ollama](https://ollama.com) and pick a model under **Settings → AI
assistant** to use the **Ask** page and AI-assisted PDF statement reading.

## Switching from QuickBooks

fin-app imports the files QuickBooks Online and QuickBooks Desktop export. It cannot read a
`.QBW` company file (or `.QBB`, `.QBM`, `.QBX`); export the reports below instead. The
[Switch from QuickBooks](https://kdcllc.github.io/fin-app/switch-from-quickbooks.html) page
on the website walks through the same steps.

**Export from QuickBooks Online:** Reports › Account List › Export to CSV or Excel, and
Reports › Journal (dates: All Dates) › Export to CSV or Excel.

**Export from QuickBooks Desktop:** File › Utilities › Export › Lists to IIF Files ›
Chart of Accounts, and Reports › Accountant & Taxes › Journal › Excel (or a CSV file).

**Import:**

1. Open the **Import** page, under Data, click **Choose file** and pick the exported
   `.iif`, `.csv` or `.xlsx` files together. They show as **QuickBooks export**.
2. Choose **Full history** (the accounts and every transaction in the Journal or IIF
   files) or **Accounts + opening balances** (the accounts and one opening balance per
   bank, card, asset and liability account, on a date you choose).
3. Click **Review import** and check each account to create or match, possible duplicates
   (**Link to existing** or **Import as new**), and anything not importable or not
   imported, each with its reason.
4. Click **Back up and import N transactions**: fin-app backs up the book first, then
   imports in one step. Importing the same files again adds nothing twice.

Accounts (with their types and sub-accounts) and transactions (with payees, memos and check numbers) come
over. Customer and vendor records, invoice and bill records, classes, sales tax, payroll and
multi-currency amounts do not. In **Accounts + opening balances** mode, equity balances are
not posted: the other side of each opening balance goes to the Opening Balances equity
account. Import one QuickBooks company per fin-app book, and do not import full history
later for a company you brought in with opening balances: balances would count twice.

## Feature reference

The rest of this section describes every page in detail.

- **Double-entry ledger** — money lives in accounts (asset, liability, income, expense,
  equity tree), transactions, and splits; every transaction's splits sum to zero. Books
  from earlier versions are upgraded automatically on open: a verified backup is taken
  first, then each payment becomes a balanced two-split transaction and each category an
  expense account.
- **App shell** — a sidebar of icon-labelled pages in groups, and a tab strip: a pinned
  page tab plus closable per-account register tabs and "Reconcile · <account>" tabs that
  stay open in the background (there is no Register sidebar entry; open a register from
  the Accounts page, from the command palette, or with Jump in a register). Closing a register or reconcile tab with unsaved changes asks "Discard unsaved
  changes?". A command palette (Ctrl/Cmd+K) searches pages and accounts. Ctrl+W closes
  the active tab (on macOS ⌘W stays Close Window); Ctrl+Tab and Ctrl+Shift+Tab cycle
  tabs. The theme follows the OS, with a light/dark override under Settings → Appearance,
  plus a comfortable or compact density. Settings is organised in tabs: Appearance, Backups,
  Updates, Shared book, AI assistant, GnuCash, Security and Modules (install or remove Business,
  Investments and Data brokers; each installed module has its own settings page).
- **Accounts page** — the account tree as a table with a toolbar (Open, Details, Edit, New,
  Close account or Reopen account, Reconcile, Opening balance, Tax lines), keyboard navigation, and a column
  chooser, with balances rolled up to a date; add, edit, close and reopen accounts, and set
  opening balances. Closing an account (also in Account details and Manage Entities) is refused while a
  subaccount is still open, and root and system accounts cannot be closed; a balance only shows a note.
  Closed accounts are left out of lists and pickers. Categories close and reopen the same way.
  Payees, customers and businesses still use Archive. Details opens the shared **Account details** dialog, which shows the account's bank
  details (bank name, account holder, routing number, wire routing number, SWIFT code,
  account number, phone, website, address, notes) and has an Edit button. The account
  number is hidden except for its last four digits until you click Show; Copy buttons copy
  the routing number, wire routing number, SWIFT code or account number, even while the
  account number is hidden. Which fields appear depends on the subtype: credit card and
  loan accounts call the bank "Lender" and have no routing, wire routing or SWIFT numbers;
  an asset or liability account with no subtype needs one first; cash, placeholder,
  income, expense and equity accounts have no bank details. If you imported an OFX or QFX
  statement for the account and its account number is empty, the form can suggest the
  account number and, for bank and savings accounts, the routing number; nothing is saved
  until you choose "Use these numbers" and save. Routing numbers are checked and an
  invalid one is not saved. The details are stored in the book (encrypted only if the book is) and its
  backups. In a read-only book you can view and copy them but not change them. Asset and liability accounts (not
  placeholders) also show the reconciled balance in a Reconciled column (hovering it shows the
  last reconciled statement date, or "Never reconciled"), and the toolbar's Reconcile button opens them. An "Account view" selector offers presets (All
  accounts, Bank & cash, Credit cards, Loans, Income, Expenses) and saved views you can
  save, rename, and delete. Filter by type and subtype (the Types and Subtypes groups), search, pick accounts with the searchable "Pick accounts" picker (a parent
  includes its descendants; its options follow the other filters, and picks show as chips), hide zero balances, or show closed accounts ("Show closed accounts"). Click any column
  header to sort ascending, then descending, then off; the tree hierarchy is kept
  (children sort within their parent); saving a view saves its sort. View totals show per-type subtotals (Net only for asset/liability-only
  views). Each view remembers the last sort you chose in it, and the page reopens on the
  last view and its sort. The Reports page has the same
  "Account view" selector (defaults to All accounts each visit): bank, card, and loan
  accounts in the view limit funding accounts and expense accounts limit categories, on
  top of the existing filters; year-sheet exports stay unscoped.
- **Register page** — one account's transactions in a GnuCash-style grid with a running
  balance (negative balances in red), an "Account details" button in the header that opens
  the same dialog (a rename there also updates the tab labels, open registers, and the Accounts and Manage Entities lists), and a toolbar (Add transaction, Edit, Delete,
  Duplicate, Jump, Reconcile, Enter, Cancel, Split). A register opens at the first day of the current month with an empty To date, so
  it shows this month's transactions; "Show all dates" lists everything, balances still count earlier transactions, and the
  default dates move on with a new month. A bank or savings register has an editable, sortable Check # column. A blank entry row at the bottom adds
  a transaction inline: Enter posts it, Esc cancels, and Ctrl/Cmd+D duplicates the
  selected transaction into it. Existing rows edit inline; the entry row's inputs use a fixed column layout, and the
  grid scrolls horizontally on narrow windows. Splits expand inline in a
  multi-split editor with an imbalance indicator that blocks saving while unbalanced;
  delete asks for confirmation. A footer shows the Present, Future, Cleared, Reconciled,
  and Projected Minimum totals. An R column shows each transaction's state (n not cleared, c cleared,
  y reconciled); clicking n or c toggles it, and clicking y asks to confirm, then
  un-reconciles that account's splits to c. The confirm says the transaction becomes
  editable again — or, when its splits in other accounts stay reconciled, that it stays
  locked until those are un-reconciled too. A reconciled transaction edits inline with a
  hint: only the category (the non-reconciled split's account), payee, memo and, in a bank or savings register, check number can change;
  the amount, date and reconciled split stay locked, and delete is still blocked. The
  row offers "Un-reconcile" (typed values are kept), or says to un-reconcile it in the
  other account when it is reconciled there. Asset and liability accounts have a Reconcile button.
  A **Find in register** box in the toolbar (Ctrl/Cmd+F inside a register tab) narrows the shown
  rows by payee, memo, split memo, check number, account or amount, says "Showing N of M
  transactions" with Clear, and leaves running balances and totals unchanged.
- **Reconciliation** — reconcile an asset or liability account (bank, cash, credit card)
  against a statement: enter the statement date and ending balance, then tick transactions
  dated on or before the statement date until the difference is $0.00 (later-dated
  transactions can be shown but not ticked). Finish marks the ticked transactions
  reconciled and records the reconciliation in a history list; Finish does not record a
  statement period with no cleared transactions; when the difference is $0.00, "Record
  empty statement" records it after a confirmation. After Finish the form resets and reads
  "Reconciled 1 transaction" or "Reconciled N transactions"; the history counts transactions (older rows show splits).
  Balances and amounts are shown as `$` currency. The actions sit in a bar that stays
  visible at the bottom of the page; while Finish is unavailable during a reconciliation
  the bar says why. Save and close also saves a changed statement date or ending balance
  and keeps the session for later. Closing the tab with a changed statement date or ending balance asks first. Back shows only when no reconciliation is in progress.
  There are no adjustment entries.
- **Import page** — one page under Data for every import. **Choose file** opens a picker for
  PDF, OFX, QFX, CSV, XLSX, IIF and GnuCash book files (`.gnucash`, `.sqlite`, `.db`, `.sql`,
  `.xml`). fin-app works out the kind from the extension, and for a CSV or XLSX file from
  whether it has a QuickBooks report layout, and names it with the format: Bank statement,
  Excel bills workbook, QuickBooks export or GnuCash book (SQLite or XML). **Not right?** offers
  the other kinds that fit the file. Several QuickBooks exports can be picked together;
  other files are chosen one at a time. The matching importer runs on the same page with
  its own review and checks, and one step bar (Choose file, Check, Review, Done) shows its
  stage. The statement import history with Undo is at the bottom of the page. Old links to
  the Statements, GnuCash and QuickBooks pages open Import. Invoice imports stay on
  Invoices.
- **Export page** — one page under Data, right after Import, that writes your transactions to a
  file for another program. A shared **From** and **To** date range (the last full year by
  default) and a list of the asset and liability accounts to export apply to every card.
  **Export QIF…** writes a GnuCash file (In GnuCash: File, Import, Import QIF). **Export IIF
  for QuickBooks Desktop…** writes an IIF file (QuickBooks: File, Utilities, Import, IIF
  Files); with the Business module installed it also holds the customer list. **Export CSV
  for QuickBooks Online…** writes the bank or card account you pick (Transactions, Bank
  transactions, Upload from file; card charges are negative, so the upload's sign option may be
  needed). **Export TXF…** opens the TurboTax export. Holding accounts (shares and metals) are
  always left out, and brokerage cash accounts are left out while Investments is installed; a
  transaction that touches one is left out whole. Invoices and payments are not exported yet.
  Names with accents may not import correctly in QuickBooks Desktop. The result shows the file
  name, the transaction count and every account left out with its count; with nothing to export
  no file is written. Exporting only reads the book, so it works on a read-only book. fin-app
  does not remember what was exported before: the dates decide.
- **Statement library** — the Import page opens with a "Bank or card statement" card (choose an account, then
  "Import transactions" or "Store statement only"), followed by an "Other imports" card. The Statements button on the
  Accounts and Register toolbars opens an account's Statements panel: a month grid per year marking each month stored, a gap or
  future, with Uploaded/Imported badges; files can be uploaded without importing, several at once, in a review with guessed
  months (from the statement text, including a plain "Statement February 2025", or the file name). PDF, OFX, QFX, CSV
  and TXT files are copied into `statements/<account>/<year>/` next to the book; removing a statement never deletes its
  file and keeps it out of the grid until it is stored again; deleting an account that still has
  statements in its library is refused until they are removed, and a renamed account keeps finding its statement files. A statement
  whose month cannot be read is not read again on every visit (unless the file could not be opened). Opening the panel adds what is missing: the account's
  archived imports (undone imports excluded) and statement files already in its folder, read-only, each on its month or
  under "Month not set". Reconcile has an "Attach statement" control and the Dashboard a "Statements" card. In
  Settings → AI assistant, an "Embed model" (a local Ollama model, called over loopback only) lets "Index statements"
  build a searchable index ("Add imported statements" adds the files of earlier imports of every account to the library), and Ask then has a `search_statements` tool whose passages are shown as
  `[statement:<id>#p<page>]` citations.
- **Statement import** — on the Import page, import bank and card statements (OFX 1.x/2.x, QFX, CSV, PDF) into an
  asset or liability account. The account is suggested and remembered (OFX bank/account
  id; for CSV, a per-account column profile). Check the lines before importing: lines
  already imported or skipped before are flagged, and a line with the same amount within
  ±3 days of an existing transaction can be linked to it instead of imported again. The
  counterpart account is suggested (payee default, then last used, then Uncategorized).
  Lines that cannot be read are listed, never dropped. Imported lines are marked cleared
  (`c`). After a successful import the source file is copied (never moved) to
  `statements/<account>/<year>/` next to the book (next to the shared book when shared);
  identical content is not copied twice, an existing archived file is never overwritten,
  the copy runs in the background after a statement import commits, and a failed copy
  shows a warning while the import stays; statement archives are named
  `<Account> YYYY-MM.ext` (the statement period's end month; without a valid period end the original name is kept), a name collision adds a
  ` (n)` suffix, and on opening a writable book a background pass renames older statement
  archives the same way ("Renamed N statement files"); spreadsheet imports are archived the same way (under "Spreadsheet imports" when rows span several accounts) but keep their source file names. Import history, at the bottom of the Import page, has "Show archived file", and lists past imports with undo, which is refused once any of its
  transactions is reconciled (`y`). Reconcile is prefilled from an OFX statement balance,
  and the Reconcile page has a "Record empty statement" button. Only USD statements are
  imported, OFX/QFX/CSV files over 10 MiB are refused, PDFs over 25 MiB or 60 pages are
  refused, and investment (INVSTMTRS) statements are not
  imported here; with the Investments module installed they open in the investment review
  instead (see Investments).
  Every format opens on one screen: the transactions appear as soon as the file is read
  (for a CSV file with no saved column mapping, once its columns are mapped), before an
  account is chosen; choosing the account opens the import list where categories are picked
  and the import is started, with no separate Review step. A check number is read from an OFX/QFX CHECKNUM, from a CSV "Check number column", or from a description such as "CHECK 1042" on money out of a checking or savings account, in every statement format; a GnuCash full import fills it too, when the number is all digits on a bank or savings account. The column is filled only on bank and savings accounts; a statement number for any other account stays in the memo as `Check N`. A saved CSV column mapping is
  applied by itself only when it fits the file (a saved header signature that equals the
  file's, or, for a file without a header row, columns that exist and parse);
  otherwise the column mapping card stays open with a notice and the mapping is not
  applied (an already applied mapping is kept when the chosen account's saved mapping
  does not fit). Once a
  mapping is applied the card folds away.
  PDF statements are read automatically when you choose the file. fin-app reads the PDF's
  text layer first and stops there when the checks pass, or when the balance equation and
  running balance pass and at least one transaction was read (only coverage or the
  statement period failed); the vision model is not started then. Otherwise it reads the
  pages with the Statements model when that is a local Ollama model that reads images,
  with thinking turned off for the request; a scanned PDF with no such model is read with
  OCR instead (when the OCR models aren't installed, fin-app downloads them first, about
  12 MB; they can also be downloaded from Settings). The best result is kept and its checks
  are shown. Page text that is not a transaction (notes under the table) is
  folded away under a closed section; only lines that may be missed transactions (a row-like
  line outside the table, or an unread line in the table that holds an amount or a date) are listed in the
  warning "These lines may be missed transactions", and every line of a vision read is
  listed there. A vision
  read also shows "Lines per page" (lines and items not read on each page, and the bank
  or card label the model gave it); the statement is assembled as bank or card by the
  majority of those labels, and choosing an asset or liability target account
  re-assembles it as bank or card without a new model call. "Read again" reads the
  pages with the vision model again and keeps the better result (with no model ready
  it repeats the whole read). A PDF a statement was read from always shows its rows: when
  only checks other than the balance equation fail, the import goes ahead; when the
  balances don't match, the overview says "Balances don't match" and what the
  transactions add up to against what the statement says, and when a balance is missing
  it says so; in both cases Import needs "I checked these lines against my statement"
  ticked first, and the tick is stored with the import. When no vision model is ready and nothing was read, the balances don't match or a balance is missing, the setup help (inside the PDF details when rows
  were read) says why (Ollama isn't running, no model installed, no Statements model
  chosen, or the chosen model isn't installed or can't read images), shows the
  `ollama pull` command to copy when no vision model is installed, and offers "Check
  again" (and "Open AI settings", except when Ollama has no models yet), which reads the
  PDF with the model once it is ready. If the OCR model download fails, the page shows the error and "Check again" downloads them again. When the PDF reader (the PDFium
  library) is missing, the setup help says so instead of showing the raw error: a development
  copy shows the `node scripts/fetch-pdfium.mjs` command to copy, an installed copy says
  to reinstall fin-app, and "Check again" opens the PDF again. While a PDF
  is being read, a status line shows the current step ("Downloading the OCR models
  (about 12 MB)…" with each file's percentage, "Reading the text layer…",
  "Running OCR — page N of M", or "Reading pages with the vision model — part N of M")
  and the elapsed time. An OCR run can be cancelled; it stops after the current page
  and shows "Cancelled", and the previous result stays. Vision model runs can also be
  cancelled when the AI provider supports it. A "Save this layout for future
  statements" checkbox remembers the column layout when a PDF passes the checks
  without the vision model. The Import page keeps its state when you
  switch to another page and back; a running OCR continues meanwhile, and the statement
  import refreshes its accounts and history on return.
- **Manage Entities** — payees, accounts and categories on tabs. Each tab has a compact list
  and a details pane side by side that scroll on their own (one at a time in a narrow window, with
  Back). Arrow keys, Home and End move through the list, Enter goes to the details, Escape returns.
  The list has a search box (case- and accent-insensitive, shows "N of M", Esc clears), sorting and
  Filters (closed, without activity). Details show the count and total, the transactions, and the
  actions for that entry. Double-click an entry or a transaction to edit it. A period control
  (This year, Year, Custom range, All time) scopes payees and categories; a payee search looks
  through every active payee, whatever the period. **Only possible duplicates** lists payees whose
  names differ only by case, punctuation (an apostrophe inside a word is joined, so MAPLE'S and MAPLES match), an ending such as `Inc`, or the reference and place a card
  statement adds after a `*`, so they can be merged. Once you have an active
  business, categories are grouped by purpose: each business, Personal, and Needs review for ones
  without a setting; that view lists every open category. New category asks for name, parent
  category, purpose and tax line (a new subcategory starts with its parent's purpose; moving a
  category says first when the purpose or tax line it takes from a parent changes, and changing the
  purpose keeps or carries the tax line, naming any line that saving would remove), Add tax categories creates categories from the lines of a business's tax form, and Set
  purpose sorts several at once. Merge into moves everything from a category to another and closes
  it; later GnuCash, QuickBooks and workbook imports use the other one.
- **Move to category** — tick transactions on Payments, in an account register (Select in the
  toolbar) or in Manage Entities and move them together. A window shows the count, total, years,
  reconciled count and what is skipped, and Undo reverses the whole move. Reconciled transactions
  move too, because only the category changes; a split payment moves only from inside a category.
- **Payments page** — opens on the current month, with a month stepper (previous and
  next month), This month, and Custom range. Search matches payee, memo or check number; Account,
  Category and Status filters and Min and Max amounts narrow the list; columns are
  sortable; a summary shows the count and total. Reconciled payments show a Reconciled
  badge, their account, date and amount are locked while payee, category and memo can
  change, and they cannot be deleted (un-reconcile in the Register first). Quick add (N, only while
  Payments is shown) and Edit open the same transaction dialog as Manage Entities; the register's
  Edit in dialog opens it too. The payments CSV and Excel export on the Reports page has a check number column.
- **Search page** — in the Books group (Ctrl/Cmd+F on any page that is not a register) searches
  every transaction in the book by text (payee, memo, split memo, check number, account or category
  name and path, or an amount), From/To dates, Account or category, Amount from/to (without sign)
  and Status. Results come newest first, up to 500 with a note when there are more; double-click,
  Enter or Open in register opens the account's register at that transaction.
- **Open pages stay in step** — a change to transactions on one page (register, Payments, Bills,
  Reconcile, imports, proposals, payee merge) reloads the other open pages. Saving a transaction
  that changed elsewhere since it was opened is refused with "This transaction was changed somewhere
  else." and a Reload, so an open page never undoes another page's change.
- **Bills Grid** — hides payees with no payments in the selected year unless they have a bill
  that year; the "Show all payees" checkbox (remembered) shows them. Each cell also shows the
  bill's amount due and status (Due, Paid, Partly paid, Overdue); clicking the status (or **Bill** in a
  selected cell's panel) opens a month panel with the
  bill's fields, files (Open, Show in folder) and linked payments. A bill due now from another year (for example a
  December bill due in January) is named above the grid with a button that switches to that year. A payment
  shown on the grid links to the bill it paid when a payee has two recurring bills.
- **Bill files** — **Upload bill file** stores a statement or payment confirmation as
  `bills/<payee>/<YYYY>/MM-YYYY-statement.<ext>` (or `-payment`) in the folder that holds the
  book, reads the amount due, due date and statement date (or the amount and date paid) for
  review, and keeps `bills/index.csv` up to date. Several files can be chosen or dropped on the
  window at once (Tauri's drag-and-drop event: the webview never receives file drops), each with
  its own kind (guessed from the name), month and reviewed fields; a file that fails to save
  stays listed with its reason while the others are saved. **Delete** on a bill or insurance
  document removes its record and then its file (`bills_delete_file`: bills and insurance folders
  only, never a link or folder; emptied folders are removed), unless another document uses the
  same stored file. **Import from folder** copies an existing
  `<payee>/<year>/` tree under these names, never changing the originals, and lists every file it
  could not place. **Check for new files** (also on opening Bills) offers files in the `bills` and
  `insurance` folders that are not indexed yet. **Find payment** and **Match all** suggest the
  transaction that paid a bill (Accept links it, Reject hides it for good); **Link manually**
  also offers transfers for card and loan bills. Page text is read from the PDF, with OCR for up
  to 40 empty pages per document; unread pages are shown as "N pages not read" or "Text not read".
- **Insurance** — a bills module page (sidebar group "Bills & insurance") keeps policy packages
  (declarations, policy, endorsements) per insurer, policy and term under
  `insurance/<insurer>/<policy> <years>/` with `insurance/index.csv`, searches their page text,
  and links premium bills to a policy. The Dashboard's **Bills due** card lists overdue bills and
  bills due in the next 14 days. On **Ask**, read-only tools (`bills_list`, `documents_search`,
  `insurance_policies_list`) answer bill and policy questions and cite the file and page;
  policy numbers are masked to the last 4 characters. `bills_prepare_record_payment` turns a
  payment confirmation into a Confirm/Cancel card: it finds the payee and the bill (creating them
  when needed), links an unlinked transaction of the same amount within 7 days or adds the payment
  from the paying account, and refuses a payment already linked to the bill.
- **Dates and window** — every date field is typed or picked, shows yyyy-mm-dd, and
  accepts m/d/yyyy; the calendar closes on outside click, Esc, Tab, or when focus leaves.
  The window's size, position, and maximized state are remembered; the first launch is
  about 80% of the current monitor, centered, a saved position on a disconnected monitor
  moves onto a visible one, and the minimum size is 900×600.
- **GnuCash integration** — in Settings, on the **GnuCash** tab: **Link book** links a
  GnuCash book (changing the linked book asks first) and **Account mapping** maps fin-app
  accounts and expense accounts to GnuCash accounts. A GnuCash book chosen on the Import
  page offers **Full import** or **Import a date range**. **Import a date range** imports
  transactions (read-only) with a review step and needs the account mapping first; it and
  Account mapping need a sqlite3 book. **Full import** does a
  one-time import of a whole book (sqlite3 or XML, plain or gzip; read-only) with a
  preview in which overlaps with existing payments can be linked instead of imported
  again, and a backup is taken before commit. **Push** (from 0.56.0) writes new fin-app
  transactions on mapped accounts into a linked SQLite GnuCash book: **Check** lists what
  would be written and what is skipped (from GnuCash, already pushed, unmapped, investment
  and others, each with its reason), and **Push** — with GnuCash closed — backs the book up,
  writes a local copy, verifies it and swaps it in; pushed transactions are never offered
  again for that book and are not re-imported. Pushes are remembered per book: linking a
  different book does not show earlier pushes as done, a book that was moved or renamed is recognised, and
  **Push from** starts the day after the last push to that book (without one, the day after the newest imported
  transaction, else 30 days before today). When a transaction has a payee, the payee becomes the GnuCash
  description and the memo goes on the splits. XML books stay read-only.
- **QuickBooks import** — on the Import page (under Data): pick QuickBooks Online or
  Desktop exports (`.iif`, `.csv` or `.xlsx`: an IIF chart of accounts, an Account List or
  Account Listing report, and the Journal report) and choose **Full history** or
  **Accounts + opening balances** (with an opening balance date). The review lists each file's
  detected kind; each account to create (with a type and subtype you can change; an
  account QuickBooks gave no usable type must be given one) or to match to an existing
  account, with the QuickBooks balance and a warning when it differs from the imported
  transactions; possible duplicates (**Link to existing** or **Import as new**); and
  transactions not importable and lines not imported, each with its reason. A backup is
  taken before commit, the import is one atomic step, and importing the same files again
  adds nothing twice. A `.QBW` company file cannot be read. See
  [Switching from QuickBooks](#switching-from-quickbooks).
- **Automatic backups** — Settings → Backups configures timestamped book backups (interval and
  retention); back up on demand or restore from prior backups.
- **Settings that travel with the book** — from 0.30.0 the default year, backup settings (including
  when the last backup ran), and the theme and density are saved in the book (as the Outlook
  connection has been since 0.27.0), so every computer that opens it uses the same ones. The book's
  location, the AI assistant settings and the window size stay on each computer. The first time a
  book is opened by 0.30.0 it takes that computer's current settings; after that the book wins, and a
  book opened read-only never changes them.
- **Shared book** — optionally keep the book in a folder on a network share: open or
  create one from first run, or move an existing book there in Settings → Shared book. Settings →
  Shared book also has **Open a shared book…**, **Switch to a local book…** and, when a local book is open,
  **Reopen shared book** (fin-app remembers the last shared book on each computer), so you can move between books without
  restarting; **Choose another book** on the shared-book screen asks before leaving it. One computer
  edits at a time (a lock file next to the book); others open read-only or take over a
  stale lock. Edits go to a local working copy, written back on Save, every 5 minutes,
  and on close; after a crash you choose how to recover unsaved changes. If the shared file was
  replaced outside fin-app (for example, a backup copied over it), this computer's last saved copy
  is kept in the share's `conflicts` folder before the shared file is opened; fin-app tells this
  apart from a normal hand-over with a small `fin-app.db.lastwrite.json` file it writes next to the
  book after each save (do not delete it). Backups are
  kept next to the shared book. Cloud-sync folders (Dropbox, OneDrive, iCloud) are not
  designed for or tested. An update can upgrade the book's schema (0.5.1 does, and 0.6.0 adds the statement-import tables, schema version 13; the account-views tables bring it to schema version 14, and the Ask page's chat and tax-line tables to schema version 15; 0.8.0 reaches schema version 17 with PDF statements, change sets, and TXF codes; 0.9.0 adds the import archive columns, schema version 18; 0.11.0 adds the Business tables, schema version 19; 0.12.0 adds estimates, recurring drafts, the time log, reminders and late fees, statements and business reports, schema version 20; 0.13.0 adds per-customer invoice numbering and the Ask page's business action state, schema version 21; 0.14.0 adds the QuickBooks import tables, schema version 22; 0.16.0 adds the account details table, schema version 23; 0.18.0 adds remembered payee names, schema version 24; 0.19.0 adds check numbers, business accounts and business tax settings, schema version 25; 0.20.0 adds category business rules, schema version 26; 0.21.0 adds merged categories, schema version 27; 0.25.0 adds bills and insurance documents, schema version 28; 0.26.0 adds invoice donations, schema version 29; 0.27.0 keeps the Outlook connection in the book, schema version 30; 0.28.0 adds the receipt library, schema version 31; 0.30.0 keeps the default year, backup and appearance settings in the book, schema version 32, and allows several bills from one payee in a month, schema version 33; 0.31.0 adds the insurance policy owner, schema version 34; 0.32.0 adds Investments, schema version 35; 0.33.0 adds keyless price sources, schema version 36; 0.34.0 adds retirement contributions, schema version 37; 0.35.0 adds precious metals, schema version 38; 0.38.0 adds Data brokers, schema version 39; 0.39.0 adds broker replies, schema version 40; 0.40.0 adds Sightings and imports, schema version 41; 0.42.0 adds the Outlook send-as address and the sightings dismissals, schema version 43; 0.43.0 drops the guardian field of family members, schema version 44; 0.44.0 adds the broker catalog overlay, schema version 45; 0.45.0 adds metal premiums and dealer prices, schema version 46; 0.47.0 adds the module schema table, schema version 47). Since 0.47.0 a new book holds only the core tables and each module (Business, Investments, Data brokers) creates its own tables, with its own schema version, when you install it under Settings → Modules; a book made before 0.47.0 already has them all and is marked as installed; 0.49.0 takes the Data brokers module to version 2 (letter templates and custom fields), applied when a book with the module installed opens. 0.50.0 takes the Business module to version 3 (an emailed mark on each invoice and estimate file; of the files made earlier, only the newest PDF and Excel made by the time the invoice or estimate was sent, or an invoice reminder went out, are marked), applied the same way; a computer on an older version then opens the book read-only. 0.51.0 takes the Business module to version 4 (each recurring schedule keeps its day of the month, so a schedule on the 31st runs on the last day of shorter months, and records why it was paused; schedules whose source invoice was already void are paused by the upgrade), applied the same way. 0.54.0 takes the Investments module to version 2 (the investment import history tables), applied the same way. 0.56.0 adds the GnuCash push records, schema version 49. 0.57.0 adds the statement library (statement files and their search index), schema version 50. 0.58.0 keeps GnuCash push records per book, adds the statement month-guess marker and a full-text index over statement text, schema version 51, and takes the Investments module to version 3 (the 2027 HSA catch-up limit). An
  older fin-app opens a shared book saved by a newer version read-only, so update every
  computer sharing a book to the same version. From 0.14.1 a book kept on this computer is
  protected the same way: it opens read-only, a banner says to install the update, and
  backing up, restoring or moving the book is refused.
- **Encryption and app lock** — from 0.37.0, Settings → Security → **Encrypt this book…** turns the
  book into an encrypted file (SQLCipher) that only opens with your passphrase, a printed recovery
  key, or a key this computer remembers. A small `fin-app.db.keys` file next to the book (and next
  to a shared book) holds the locked key; do not delete it. The wizard keeps a plaintext copy
  (`fin-app.db.plaintext-premigration`) and older backups unencrypted; delete that copy once the encrypted book opens on every computer. The app locks after 15 minutes without activity (Settings → Security sets 1–60
  minutes or never), when the screen locks and when the computer sleeps. Encrypt a shared book only
  after every computer that uses it runs 0.37.0 or newer: a fin-app older than 0.37.0 cannot open an
  encrypted book, not even read-only. If you lose the passphrase, the recovery
  kit and every computer's recovery copy, the book cannot be opened.
- **Ask page** — a local chat over the open book, laid out as a list of chats (grouped by date,
  with search and rename; renaming keeps a chat in its date group) next to the conversation,
  with one box for your question and attached files. It uses only a local Ollama model over
  loopback; cloud models are refused. Answers cite the transactions they come from, and
  amounts are checked against the tool results (a figure check, plus one repair turn when
  a figure is not found). Tax answers carry a "not tax advice" disclaimer. Chat history is
  saved in the book. Without Ollama the page asks you to set it up in Settings → AI assistant. The assistant can also propose
  changes (categories, payees, memos, reconcile marks, and tax lines); proposals are
  staged and shown as cards in the chat, and no ledger change is made until you commit
  them on the Proposals page. When a business exists, the assistant can also read
  customers, invoices, receivables, unbilled time, estimates and revenue, and prepare
  business actions (such as creating or issuing an invoice); a prepared action shows a
  Confirm/Cancel card in the chat and is written only when you click Confirm. Confirm cards
  also record a bill payment (see Bills), donate an invoice to a nonprofit (personally or by a
  business, linking out-of-pocket cost transactions, all in one database transaction), and record
  a receipt split by category (`receipts_prepare_record`: the items must add up to the total; an
  imported transaction of the same total within 5 days is re-split with its bank or card side kept,
  otherwise a new split transaction is added; `receipts_list` lists the Receipts page's receipts so
  one can be recorded and linked by id). Confirm cards also create an account or add a payment,
  deposit or transfer between your own accounts; these tools are offered only when your message looks like a request to
  record something (a question such as "Did I pay…" is not one; "Was charged $45 at the gas station, add it" is), so a plain question keeps the room for attached files, and a payment added in chat is
  not linked to a specific bill (it counts toward the payee's recurring bill in its own month). The outcome
  is kept with the chat and the assistant remembers it. The chat, and any request in flight, survive switching
  to other pages; reopening restores the last conversation, and an "interrupted" notice
  appears if a request could not finish. Searching payments in Ask also matches check numbers. Ask also answers how-to questions
  about fin-app: it answers from the Help topics and links to them,
  and those topics open without a model. Tables in answers show as tables. Account bank details (routing and account
  numbers included) are never available to the assistant or its SQL tool.
- **Proposals page** — one sortable table of every change set (status, number of changes,
  proposed and last-activity dates) with a status filter; the selected set opens below it.
  Accept or reject each item, or use Accept all and Reject all; Commit and Undo ask for
  confirmation. Tick sets and Delete Selected (or Delete on the open set) removes them after
  confirmation: applied changes stay in the ledger, a deleted committed set can no longer be
  undone, and a deleted staged set is discarded unapplied. If
  the book changed since a proposal was made, the commit is refused as stale, and
  recategorize, payee, and memo items on reconciled (`y`) transactions apply (the
  amount, date, and reconciled split stay locked).
- **AI assistant settings** — in Settings → AI assistant: pick the Ollama Ask model and a separate Statements model
  ("Same as Ask model" by default; vision-capable models are labelled), with a hardware
  profile and tier recommendation, and context size. Statement import uses the
  Statements model. An opt-in read-only SQL tool is off by
  default; when on, queries can only read the assistant views and results are shown with
  the SQL. A "Statement OCR" subsection shows the OCR model status, downloads the models
  with progress, and shows the licence notice.
- **Tax lines** — assign a tax line to an account on the Accounts page; the assistant's
  tax questions use these assignments (its `tax_line_summary` tool). The tax lines dialog
  can export a TXF file: choose Summary or Detail and a year, preview the records and any
  skipped lines, then write the file. The TXF codes come from a migration; the HSA lines
  have no code. A business's own Schedule C TXF file is exported from Business Reports → Tax.
  The file follows the TXF spec, including its departures for some codes; how TurboTax imports
  those lines has not been verified.
  The personal TXF leaves out categories of a business that files its own return. The Tax tab's
  CSV, Excel and PDF exports end with a statement of the "other deductions" line, and meals on a
  form without a meals line are named in a note.
- **Business** — a sidebar section (shown while Business is installed on Settings → Modules) with Invoices,
  Estimates, Customers, Time Log, Deposits & Matching, Receivables, Receipts, and Business Reports;
  the Business settings page (in the Business group, or via **Settings → Modules → Settings**) manages one or
  more businesses with a default business, each with a logo (PNG, up to 1 MB), an invoice
  numbering pattern (optionally reset yearly, and numbered per business or per customer —
  per customer needs `{CUST}` in the pattern and uses each customer's code, 1–20 letters,
  digits, `-` or `_`, unique per business — with its own counter), payment terms, payment instructions, a tax
  rate, deposit accounts, and custom fields printed on invoices, plus an estimate numbering
  pattern and validity (days), email templates (invoice, reminder, estimate; from 0.49.0 a custom
  field labelled "PO Number" is the placeholder `{po_number}`, taken from the invoice or estimate, then the
  customer, then the business; a reminder for several invoices uses only the customer and business), and a late-fee
  rule (none, percent or flat, after a number of days). Invoices have hourly,
  item, and expense lines with tax and discount; you can issue, mark sent, void, create a
  credit note, write off, or duplicate an invoice, and back-fill a past invoice with its
  own number and attach its original file; an issued invoice for a nonprofit can be donated, all or part of its
  balance, as your personal or business in-kind giving (a "donation" credit note, no ledger entry, with out-of-pocket
  expense transactions linked to it and an In-kind giving report that notes donated time is not a tax deduction); a number can also be typed when issuing, with a
  preview of the next number. An invoice can be deleted after typed confirmation when it has no payments or credit notes
  and is not the source of a recurring schedule (a credit note only while draft or void); this removes its archived files that no
  other document uses; numbers are not reused. The invoices list has a summary strip, status
  chips, search and a row Actions menu, and the invoice detail shows Amount due (open), Paid or Total by state with a
  primary action and a More actions menu. A PDF and an XLSX are generated into
  `invoices/<customer>/<year>/` next to the book (next to the shared book when shared),
  the PDF with a classic letterhead layout, a bordered line table, "Page x of y" and a
  DRAFT, PAID or VOID stamp; an existing file is never overwritten, and an unchanged invoice is not regenerated.
  From 0.49.0, an invoice or estimate whose period spans at most 31 days, with at least one line
  dated in it, shows an empty dated row for each day without a line (invoice screen, PDF and XLSX; nothing
  is stored and totals do not change), and a **Total qty** row sums every line's quantity on the
  invoice screen, in the invoice editor, and in the PDF and XLSX.
  Payments are tracked on a cash basis by linking existing ledger deposits (the ledger
  is never changed): Deposits & Matching suggests matches, including one deposit paying
  several invoices (up to 8) of one customer or, as a low-confidence fallback, of several
  customers, and a deposit up to 3% short of its invoices, whose shortfall is written off as a
  "Processing fee" credit note dated the deposit date when you confirm it; it lets you link a
  deposit by hand, including partial amounts, with a customer filter and "Fill oldest first", and
  lets you ignore deposits that are not invoice payments; a payment can be unlinked. A deposit can
  also be applied from the register's "Apply to invoices" button (which asks for the business when
  the deposit belongs to more than one) or from an invoice's "Link a deposit". An invoice's "Record payment" records a payment without a deposit. Receivables shows
  aging buckets and customer balances, and the Dashboard has an "Accounts receivable"
  card. A tracker import wizard reads a tracker xlsx workbook (the sheet can have any name; you
  pick the sheet or sheets) and imports every cell or lists it as unparsed; it proposes
  deposit links, is safe to re-run, and numbering continues after imported invoice numbers that match the business's pattern.
  A past-invoice xlsx import wizard reviews each file's mapped fields, lines, and unparsed
  cells before anything is written. Estimates have their own numbering, are sent by email,
  marked accepted or declined, and converted to an invoice draft. An invoice can be set to
  recur weekly, biweekly, or monthly, which generates the due drafts when the Invoices page opens. The Time Log records
  hours per customer and bills unbilled time into invoice drafts. Invoices, estimates, reminders
  (Send reminder on an overdue invoice, Remind on Receivables, Remind all overdue on Customers) and
  customer statements open a review window: To (one or more addresses, starting with the customer's
  billing emails), Cc, subject, message and the PDF. With an Outlook account connected in Business
  settings → Email (enter the app registration's application (client) ID once per book, then
  Connect Outlook…; Send test email checks it), Send sends it with the PDF attached and marks it
  only after Microsoft accepted it; an unknown result says to check Sent Items and is never sent
  again by itself. The client ID, the account and the refresh token are kept in the book (each
  computer also keeps a copy of the token in its password store), so every computer that opens the
  book can send without signing in again; anyone with the book file can send as the account until
  it is disconnected. Without a
  connection, Open in mail program opens a `mailto:` draft (attach the PDF yourself).
  With Outlook connected, **Send to me** in the review window (from 0.50.0) sends the edited
  subject, message and files to your own address, or one you type, with "[Test]" before the
  subject; nothing is marked sent and no reminder is logged. A real send marks the attached files
  emailed. The **Documents** list of an invoice or estimate has **Delete** on PDF and Excel versions
  that were never emailed: after you confirm it removes the file from the archive folder and the
  record from the book (a file another record also uses stays on disk; a file saved from another
  computer that isn't found here stays listed). Emailed versions show **Emailed** and are kept, and so are, from before 0.50.0, the newest
  PDF and Excel made by the time the invoice or estimate was sent or reminded, and files you attached yourself.
  Receivables lists overdue invoices with the last reminder date, suggests late fees, and archives a
  customer statement PDF.
  Business Reports has tabs: Profit & loss (the default; cash or accrual, with a chart and
  totals by source, category and month), Expenses (top categories chart, totals by category and
  payee, a **Business setting** column in the category table, and the transactions behind them, each
  with **Why it counts** (By category, By account or Chosen) and Not business with Undo), Tax, Revenue
  (invoiced vs collected), 1099 (a reconciliation), Year-End Income, and Tracker export (the
  tracker layout). Profit & loss, Expenses and Tax export CSV, XLSX and PDF; Revenue, 1099 and
  Year-End Income export CSV and XLSX; Tracker export is XLSX only. PDF reports continue over as many
  pages as they need. Which transactions count as a business's is decided by its business
  accounts (an account belongs to one business) and by category rules, and a single transaction
  can be overridden with Business… in the register. A choice on the transaction wins, then the
  category's rule, then the account. Each expense category except Uncategorized is set to
  Automatic, Always (a named business) or Never business; subcategories follow their parent unless
  they have their own setting, and a split payment counts line by line. The setting is in four
  places: Business settings → Categories, an expense account's details, the Expenses report, and
  Manage Entities → Categories. Changing a category also changes past years. Link each invoice payment to its bank deposit on the Deposits & Matching page; without the link the same income can be counted twice. In
  Business settings each business also gets a legal structure and tax treatment (Schedule C,
  1065, 1120-S or 1120); the Tax tab sorts its income and expenses onto that form's lines for
  2022 to 2026 (2025 is the last edition for 1120-S and 1120), using the business's own choice of
  line, else the account's tax line translated to the form, and lists items still without a
  line. It is a preparation aid, not a tax return or tax advice, and a TXF file is available for
  Schedule C only. The Business settings page is tabs (Profile, Tax & accounts, Invoices &
  estimates, Email, Late fees, Custom fields, Categories) with one Save. The Categories tab saves
  at once instead; it can search, change several categories together, and suggest those with "business" in their name. Switching business with unsaved
  edits asks first.
- **Receipts** — a Business page with two tabs. **Receipts** keeps receipt PDFs and photos
  (JPG, PNG) per business (or Personal): **Add Receipts…** reads each file (PDF text, OCR for
  scanned pages and photos), fills in the merchant, date and total, matches the payee, copies the
  file to `receipts/<business or Personal>/<year>/<date> <merchant>.<ext>` (never twice) and keeps
  `receipts/index.csv` up to date. A PDF of several pages (receipts scanned together) opens a
  split window: each page with a picture, a **Starts a new receipt** tick (suggested: a new
  receipt on each page unless the page has no date and the one before has no total yet) and the
  merchant, date and total of each receipt; each part is saved as its own PDF (pages copied with
  PDFium, the scan unchanged), or **Keep as one receipt**. A page holding several receipts gets a
  box per receipt (drawn by hand, **Side by side** / **Top and bottom**, or suggested from where
  the text sits, with blocks joined when one has no date and the one before no total); each box
  is saved as a PDF picture of just that area (200 dpi) with only the text inside it, and a
  one-page PDF whose text looks like several receipts opens the window too. Photos (PNG, JPEG)
  work the same way: OCR finds the receipts, and each box is cut from the photo in its own format.
  **Split into Several Receipts…** on a saved, unlinked PDF or photo receipt opens the same window
  and replaces the record with the parts (the original file stays). Filter by business, year and linked status, search the text,
  edit a receipt's details and notes, open or reveal the file, and delete the record (the file
  stays). Files are named after the matched payee (else the merchant read) when added, and
  **Save Receipt** renames and moves the file to match the edited date, payee or merchant, and
  business (`bills_rename_file`: inside `receipts/` only, same file type, never overwrites, an
  emptied folder is removed). A receipt suggests transactions with the same total within 7 days, the same payee first,
  to **Link**. **Missing Receipts** lists a business's expense transactions for a year with no
  receipt linked (the business expense rules of Business Reports), optionally only those of $75 or
  more, with **Attach Receipt…** to store a receipt already linked to one.
- **Investments** — a sidebar section (shown while Investments is installed on Settings → Modules).
  **Portfolio** lists brokerages with their holdings, lots and gains, a **Current prices**
  strip (latest price, change since the previous stored price, source and time) and closed
  brokerages with **Reopen**; an empty brokerage can be deleted and one with history closed.
  **Securities and prices** keeps typed prices and, when live prices are on in
  Investments settings, keyless quotes from Yahoo Finance, CNBC and goldprice.dev.
  **Retirement** tracks contributions against editable IRS limits, withdrawals, rollovers and
  totals by tax treatment (values include cash). **Metals** tracks bullion products, spot
  prices, melt value, storage places and premiums.
  **Import** (from 0.54.0): an investment OFX/QFX statement, a brokerage CSV (the column
  mapping is saved for the next file with the same columns) or the investment accounts of a GnuCash book open in one
  review on the Import page. Securities are matched by CUSIP or ticker and new ones are created
  only when you click **Import**; trades already in the book are skipped, also when the same
  trade comes from another file type (two different trades with their own transaction ids are never treated as duplicates, and identical rows without ids get a **Keep both** choice); a file with several accounts is split by account; a CSV has an **Amount excludes fees** option; a sale with no purchase history waits for an opening position (or is skipped); cash moves and bank-side cash ask for an account; anything not imported is listed. **Investment reports** (from 0.55.0): capital gains
  by tax year (lot by lot, short and long term, retirement apart, CSV in Form 8949 column
  order), net worth by month (investments at market value), allocation at a date by asset type
  and tax treatment, and each brokerage's money-weighted annual return (XIRR); a holding with no
  price on the date uses its latest earlier price ("`price from <date>`") or its cost ("`no price, at
cost`"); each report exports to CSV. fin-app keeps records and does not give
  tax or investment advice.
- **Data brokers** — an optional module (from 0.38.0): a **Privacy** sidebar group (Family,
  Brokers, Letters, Replies, Sightings) shown while the module is installed on **Settings → Modules**; add the first member from **Privacy settings** → **Open Family**. **Family** adds, edits and archives each person with a consent
  value (self, agreed or none; none is skipped; there is no guardian value, so
  children get no letters and a book's former guardian members become none). A letter gives
  the person's name, places (city and state) and email addresses, never a birthday, phone
  number, street or ID; the letters follow [gary23w/f-ck_data_brokers](https://github.com/gary23w/f-ck_data_brokers). **Brokers** has **Include every
  registered broker** (on by default) and turns single brokers off; **Refresh catalog** (from 0.44.0) fetches the California, Oregon and Texas registry list only when you click it and opens a review of added, registered-again, no-longer-registered and changed brokers (a changed mailbox or opt-out page is never pre-ticked); only ticked items are saved, in the book (from 0.52.0 a ticked broker whose site or mailbox clashes with another broker is skipped with the reason, and the rest are saved; the review lists each broker's state and can be searched and filtered by kind), and a broker no longer registered stays, tagged **No longer registered**, with no new letters. **Privacy settings** (in the Privacy group)
  sets the state of residence, an optional letter intro and closing, and letters per day (1 to
  50, default 10); from 0.49.0 it also has a letter template editor (subject and body with
  placeholders such as `{name}`, `{broker}` and `{date}`; the body keeps one `{request}` block and
  the reply reference always ends the subject; owner text, custom values and the filled letter pass
  the same text rules as the intro, else that person gets the default letter, flagged) with a
  preview for any person and broker, and household custom fields; **Family** edits each
  person's own custom fields, which win over a household field with the same key. **Letters**
  shows one section per person (a sample letter for anyone with nothing to send today), previews each letter with the law it cites and connects Outlook
  (the application (client) ID is set in Business settings → Email); **Send** asks you to
  confirm the recipients, failed letters wait under **Not sent** with **Send again** (which
  warns when a letter may already have been sent), and every letter is recorded in the book.
  **Send to me** (from 0.50.0), under each letter, sample letter and follow-up and in the
  template editor's preview, sends that letter to your own address, or one you type, with
  "[Test]" before the subject and no reply reference; a test is not recorded, uses no daily limit
  and expects no reply.
  **Replies** (from 0.39.0) checks the module's Outlook Inbox and Junk Email when it opens and on **Check
  replies** (read-only; the module's sign-in asks once more for Mail.Read), sorts each broker
  reply (rules first, then the local Ask model, else **Needs review**), shows a confirmation
  link only when the mail is authenticated and the link is on the broker's own domain, and opens it only when you
  confirm, and lets you mark a reply handled. From 0.52.0 a reply found in Junk is labelled **Found in Junk**, the local model sorts at most 20 replies per check (the rest wait as Needs review), and a reply the model judges done does not cancel the follow-up until you press **Confirm done**. **Letters** lists **Follow-ups due** (one per
  letter past its deadline with no closing reply) and sends them after you confirm, within the
  daily limit. **Sightings** (from 0.40.0, optional) searches Tavily for which brokers list a
  consenting adult (only name, city and state are sent, only when you press **Search now**,
  never for skipped people); it stays off until you store a Tavily key and accept
  the notice in **Privacy settings**, keeps only each listing's address and match label,
  and marks a Likely or Confirmed listing **Gone** after two searches miss it following its letter (**Back** if it
  returns). **Family → Import from data-broker-removal…** reads that project's data folder,
  lists everything it will and will not import with the reason, asks keep / replace / add for a
  person already in the book, and brings letters it sent in as sent letters, all in one step.
- **Help** — the **Help** page at the bottom of the sidebar, above Settings: searchable topics
  grouped by section (Start, Import, Books, Business and Ask), available offline, covering every
  import. A **Help** button on every import screen (Import, Settings → GnuCash and the
  two invoice importers) and on Ask opens the topic in a dialog over the screen, so an import in
  progress is kept. Ask answers how-to questions from the same topics.
- **Auto-updates** — Settings → Updates checks for updates, downloads and installs them, and
  prompts to restart; release publishing is documented in
  [docs/RELEASING.md](docs/RELEASING.md).

## Development environment

### Prerequisites (all platforms)

- **Node.js** ≥ 20 (developed with v22) and npm
- **Rust** stable toolchain via [rustup](https://rustup.rs) (developed with 1.97),
  including `rustfmt` and `clippy` components:

  ```sh
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y \
    --default-toolchain stable --component rustfmt --component clippy
  ```

- **Perl** (and `make` on Linux/macOS): the encrypted-book build compiles a vendored OpenSSL for
  SQLCipher. Linux and macOS usually have Perl already; on Windows install Strawberry Perl (GitHub's
  Windows runners include it).

### Linux

Tauri needs WebKitGTK and friends (Debian/Ubuntu package names):

```sh
sudo apt update
sudo apt install -y \
  libwebkit2gtk-4.1-dev \
  build-essential \
  curl \
  wget \
  file \
  libxdo-dev \
  libssl-dev \
  libayatana-appindicator3-dev \
  librsvg2-dev
```

`libwebkit2gtk-4.1-dev` pulls in the required GTK3, libsoup3, JavaScriptCoreGTK, and
D-Bus development libraries. For `.deb`/AppImage bundling also install `patchelf`.
See the [Tauri Linux prerequisites](https://tauri.app/start/prerequisites/) for other distros.

### Windows

- Microsoft Visual Studio C++ Build Tools (Desktop development with C++)
- WebView2 runtime (preinstalled on Windows 10 1803+ / Windows 11)

### macOS

- Xcode Command Line Tools: `xcode-select --install`

## Commands

| Command                                                            | What it does                                                                                                                               |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm install`                                                      | Install JS dependencies and fetch PDFium (see [PDF import and OCR setup](#pdf-import-and-ocr-setup))                                       |
| `npm run tauri dev`                                                | Fetch PDFium if missing, then launch the desktop app with hot reload (Vite on :1420)                                                       |
| `npm run tauri build`                                              | Build the release binary + installers (`src-tauri/target/release`)                                                                         |
| `npm run dev`                                                      | Frontend-only Vite dev server                                                                                                              |
| `npm run build`                                                    | Type-check (`tsc`) and build the frontend bundle                                                                                           |
| `npm run lint`                                                     | ESLint over `src/` and `tests/`                                                                                                            |
| `npm run format`                                                   | Prettier write                                                                                                                             |
| `npm run format:check`                                             | Prettier check (CI-safe)                                                                                                                   |
| `cargo fmt --check`                                                | Rust formatting check (run in `src-tauri/`)                                                                                                |
| `AGENT_LIVE=1 npx vitest run tests/live/agent-golden.live.test.ts` | Opt-in live evaluation of the Ask assistant against a local Ollama model (`AGENT_LIVE_MODEL` picks the model); not run by `npm test` or CI |
| `cargo clippy`                                                     | Rust lints (run in `src-tauri/`; needs Linux packages above)                                                                               |

### PDF import and OCR setup

PDF statement import needs the PDFium library in `src-tauri/pdfium/`, which
`npm run tauri dev` and builds use. `npm install` (its `postinstall` script) and
`npm run tauri dev` (its `npm run pdfium:dev` step) fetch it automatically for this
computer's platform: the pinned release, checked against its SHA-256, and skipped when
it is already present. The automatic fetch does nothing when `CI` is set (to anything
but empty, `0` or `false`) or when `FIN_SKIP_PDFIUM=1`, and a failed download prints a
warning instead of failing the install. Run `node scripts/fetch-pdfium.mjs` to fetch it
by hand or to retry after that warning. Optionally run
`node scripts/fetch-ocr-models.mjs` to fetch the OCR models for the OCR tests (point
`OCRS_MODEL_DIR` at the directory); the app downloads the models itself the first time
a scanned PDF needs them, and they can also be downloaded from Settings.

In dev builds the OCR and PDF crates are compiled optimised (one
`[profile.dev.package.<crate>]` table per crate in `src-tauri/Cargo.toml`), so OCR in
`npm run tauri dev` is no longer slowed by unoptimised dependencies.

### Linux Snap note (VS Code / Code Insiders)

When VS Code is installed via Snap, inherited GTK module paths can load Snap runtime
libraries (`/snap/core20/...`) that are ABI-incompatible with host `glibc`, causing:

- `symbol lookup error: ... libpthread.so.0: undefined symbol: __libc_pthread_init`

If that happens, run Tauri with Snap GTK environment variables removed:

```sh
env -u GTK_PATH -u GTK_EXE_PREFIX -u GTK_IM_MODULE_FILE npm run tauri dev
```

If `localhost:1420` is refused, check whether the Tauri process crashed with the symbol
lookup error above and restart using the command in this section.

## Project layout

- `src/` — React + TypeScript frontend
- `src/help/` — the Help topics, search and the `HelpLink` button
- `src/modules/` — built-in modules (see its [README](src/modules/README.md)); the Business module's wiring is in `src/modules/business/`, its pages in `src/modules/business/pages/`, and its logic and SQL in `src/core/business/`; installable modules (Business, Investments, Data brokers) are installed or removed per book on Settings → Modules
- `src-tauri/` — Rust backend (Tauri commands, config in `src-tauri/tauri.conf.json`)
- `scripts/` — the PDFium and OCR model fetch scripts
- `scripts/release-notes.mjs` — reads a version's section from `CHANGELOG.md` for CI
  (`extract`, `check`, `list`); tests in `scripts/release-notes.test.mjs` (`node --test`)
- `CHANGELOG.md` — what changed in each release; each version's section becomes its GitHub
  release notes and the in-app update notice
- `THIRD_PARTY_NOTICES.md` — third-party licence notices
- `docs/RESEARCH.md` — research report the project plan is based on
- `docs/design-system.md` — design tokens, themes, shared components, and the page standard
- `site/` — the project website, published to GitHub Pages by `.github/workflows/pages.yml`
- `scripts/site-screenshots/` — regenerates the site screenshots from a made-up demo book; see its README
- `docs/RELEASING.md` — release runbook (minisign-signed updater artifacts; OS installers unsigned)
- `_memory/work/goals/` — goal and task scratch (gitignored)
- `goals/` — legacy pre-kit goal archive (read-only history)

> Note: `*.xlsx` files are git-ignored on purpose — the source workbook contains real
> personal financial data and must never be committed.

## License

[MIT](LICENSE) © 2026 King David Consulting LLC.

Some skills under `.claude/skills/` are vendored from third-party projects (see
`skills-lock.json` for sources) and remain under their original licenses.
