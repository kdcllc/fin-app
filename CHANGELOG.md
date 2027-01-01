# Changelog

What changed in each release of fin-app, newest first.
Each version's section becomes its GitHub release notes and the in-app update notice, so a PR that bumps the version must add its section in the same format.

## [0.58.0] - 2027-01-01

A stability release: it clears the open backlog of fixes from the last several releases.

### Fixes that affect your numbers and data

- **Investment import.** An impossible date such as February 31 is flagged before import instead of failing at the end. Taxes and load fees in OFX files now count toward cost and proceeds. Capital-gain distributions (long and short term) are imported instead of listed as skipped. An opening position dated after the sale it covers is refused with a reason.
- **No double imports.** Two different trades with their own transaction ids are never treated as duplicates; identical rows without ids get a **Keep both** choice. Re-importing a CSV or GnuCash book that you imported with an earlier version no longer adds its rows a second time. All of a brokerage's cash from a GnuCash book now lands in one account.
- **Investment reports.** A retirement account recorded as taxable is reported in the right section; holdings with no brokerage no longer inflate the performance rate; the cash row is kept when you filter by a parent account; investment income booked under the Investments income accounts is no longer counted as money you added. A holding with no price after a sale recorded outside fin-app no longer shows a negative value in net worth.
- **Push to GnuCash remembers each book separately.** Linking a different GnuCash book no longer shows earlier pushes as already done, and a book you moved or renamed is recognised, so nothing is pushed twice. **Push from** now starts the day after your last push to that book. Memos are written when a transaction has a payee, and a currency with an unusual smallest unit is skipped with a reason.
- **Statements.** Deleting an account that still has statements in its library is refused with a message. Renamed accounts keep finding their statement files. Undoing an import no longer removes a statement you had uploaded for the same file. A statement whose month can't be read is not read again on every visit, unless the file could not be opened.
- **Bills Grid matches the Dashboard.** Every unpaid recurring bill in the year now shows in the grid, not only those due in the next two weeks, so a bill the Dashboard lists as due later this month is no longer missing. A bill due now from another year (for example a December bill due in January) is named above the grid with a button that switches to that year; the grid no longer says there is nothing due. Amounts line up under the month headings. A payment shown on the grid links to the bill it paid when a payee has two recurring bills.
- **Settings.** Typing the default year no longer loses a digit.

### Smaller improvements

- **Imports page.** **Skip all possible duplicates**, reasons listed one per line, a commit bar that stays on screen, and **Commit import** turns off once the import is done. The investment review locks while it commits, handles files with several accounts, and has an **Amount excludes fees** option for CSV files.
- **Statements panel and AI settings.** Clicking an empty month stores the file in that month; the month's files scroll into view; the grid holds at narrow widths and shows **No statements yet** when empty. The embedding model list shows only embedding models, and a saved model that is no longer installed is shown as **(not installed)**.
- **Ask.** Clicking a suggested answer clears what you typed. Questions like "Did I pay…" no longer offer to change your book, while "Was charged $45 at the gas station, add it" does. A confirmed change can't run twice after a reload.
- **Payees.** Names that differ only by an apostrophe, such as MAPLE'S and MAPLES, are matched as the same payee; names you saved before keep matching.
- **Data brokers.** **Refresh catalog** updates every broker a registry row names and keeps each broker's own mailbox; the review can't be closed while changes are being applied.
- **Accessibility.** Disabled buttons stay reachable and say why; status messages are announced; same-named accounts are told apart in pickers.
- **Help.** New topic on importing investments; help search ignores common contractions.

### Notes

- This release upgrades your book once (core schema 51) and the investments module once (adds the 2027 HSA catch-up limit). Back up before you update; an older version cannot open the upgraded book.
- WebP images attached in Ask are refused; save them as PNG or JPEG.
- Undoing an import removes statement-library entries that the import itself created, including an ending balance you entered on them.

## [0.57.1] - 2026-12-31

### Fixes

- **Imported statements show up in the account's Statements grid.** A statement imported in 0.57.0 could be archived in the account's folder but missing from its month grid if you left the import screen before the copy finished. The import now adds the statement to the grid as soon as the file is archived.
- **The grid finds statements already in the folder.** Opening an account's **Statements** fills in anything missing: statements from earlier imports of that account, and statement files already in `statements/<account>/<year>/` next to your book. Each goes to its month (from the file name or the statement text), or under **Month not set**. Statements with no month get one when it can be read. A short note says how many were added. Files are never moved or changed, and files from imports you undid are left out.
- **Removed statements stay removed.** A statement you remove from the library is not added back automatically; storing or importing the same file again brings it back.
- **Better month guess.** Statements that say only a month and year, such as "Statement February 2025", now get that month instead of "not found".
- **Upload review.** A month you type reads **set by you**; the month field is no longer cut off in a narrow window; after storing, **Done** replaces the leftover "Store 0 statements" button. The statement card on the Imports page lists TXT files.

## [0.57.0] - 2026-12-31

### What's new

- **Statements on every account.** Accounts and the Register have a **Statements** button that opens the account's statements as a month-by-month grid, one row per year. Stored months show whether the file was uploaded or imported; missing months are marked.
  - **Upload statements** stores statements you already used to balance the account, without importing their transactions. Drop several files at once: each gets a guessed month (from dates in the statement text, such as a statement date or period, or from the file name) that you can correct or fill in before storing. PDF, OFX, QFX, CSV and TXT files are accepted.
  - Files are copied (never moved) into `statements/<account>/<year>/` next to your book. Click a month to view, replace or remove the file, or to record its ending balance. Removing a statement from the library never deletes the file.
  - **Import statement** opens the statement import with the account already picked.
- **Clearer Imports page.** **Bank or card statement** is now the first card: pick the account, then **Import transactions** or **Store statement only**. Spreadsheets, QuickBooks and GnuCash imports are under **Other imports**.
- **Reconcile** has **Attach statement**, which stores the statement for that account and month with the balance you entered, and shows **Statement on file** when one is already stored.
- **Dashboard** has a **Statements** widget that shows each account's latest stored month and how many of the last three months are missing.
- **Ask can read your statements.** In Settings, AI, choose an **Embed model** (for example `nomic-embed-text` in Ollama), then click **Index statements**. Ask can then search your stored statements and cites the file and page; click the citation to open it. Everything runs on your machine. **Add imported statements** adds files archived by earlier imports to the library.
- **Help.** A new topic, Statements.

### Notes

- This release upgrades your book once (core schema 50) to add the statement library. Back up before you update; an older version cannot open the upgraded book.
- Statement text and its index are stored in your book, so the book file grows as you index statements.

## [0.56.0] - 2026-12-28

### What's new

- **Push to GnuCash.** Settings, on the **GnuCash** tab, has a new **Push** tab that adds transactions you entered in fin-app to your linked GnuCash book.
  - Set **Push from**, click **Check**, review the list and tick what to push. Rows that may already be in GnuCash start unticked.
  - fin-app backs up the book first, writes the new transactions, then reads the book again to check them. The result shows the backup path.
  - It only adds transactions; nothing already in GnuCash is changed. Close GnuCash first, and use a SQLite book.
  - Transactions imported from GnuCash are never pushed back, and a pushed transaction is never offered twice.
- **Help.** The Use a GnuCash book topic has a new section, Push to GnuCash.

### Notes

- This release upgrades your book once (core schema 49) to remember what was pushed. Back up before you update; an older version cannot open the upgraded book.
- Edits made in fin-app after a push are not sent to GnuCash.

## [0.55.0] - 2026-12-28

### What's new

- **Investment reports.** A new **Investment reports** page in the Investments group, with four tabs and an **Export CSV** button on each.
  - **Capital gains** lists the sales of a tax year you pick, in short-term, long-term and retirement sections with totals. The CSV follows the Form 8949 column order.
  - **Net worth** shows assets, liabilities and net worth for each month over 12, 24 or 60 months.
  - **Allocation** splits the value on a date by asset type and by tax treatment, with percents.
  - **Performance** shows the annualized return (XIRR) for each brokerage and for all of them, for the year to date, 12 months, 3 years or since the first deposit. A period under 30 days from the first flow shows a reason instead of a rate.
  - A holding with no price on the date is valued at its last older price and listed as `price from <date>`, or at cost and listed as **no price, at cost**.
- **Help.** The Investments help has a new section, Investment reports.

### Notes

- Gains are for your own records, not tax advice. There is no book upgrade in this release.

## [0.54.0] - 2026-12-28

### What's new

- **Import your brokerage trades.**
  - **Import** now recognises a brokerage OFX or QFX file and a brokerage CSV file when the Investments module is installed, and shows one review before anything is saved.
  - Pick the brokerage account for the lines, or add one on the spot.
  - A CSV file asks you to confirm its columns and what each action word means (buy, sell, dividend and more). **Save mapping** remembers it for the next file with the same columns.
  - **Securities** shows which ones are already in your book and which are new. A new security is created when you import, and you can fix its name and kind first.
  - Deposits, withdrawals and lines that name an account outside the brokerage get an **Accounts for cash** choice. fin-app picks the account with the same full path when it finds one.
  - Importing the same file again, or a CSV that repeats trades from an OFX file, marks those lines **Already in your book** and adds nothing twice.
  - A sale with no known purchase is marked **Basis unknown**. Type the shares you held, what you paid and the date, or skip the line. **Import** stays off until each one is settled.
  - Everything in the file that is not turned into a line is listed under **Not imported** with where it was and what it said, and an OFX file with statements for a second account asks you to tick **Import all lines into this account**.
  - After **Import**, **Open Portfolio** shows the new holdings and lots.
- **GnuCash investments.** Choose a GnuCash book, click **Not right?** and pick **Investments** to bring in its stock and fund accounts: buys, sales, dividends, reinvested dividends, splits and prices. If the book has more than one brokerage, you pick which one. The GnuCash **Full import** still skips these accounts and now points you to this review.
- **Help.** The Investments help has a new section, Import trades from your brokerage, and the Import overview mentions investment files.

### Notes

- **Book upgrade.** The investments module upgrades to schema 2 the first time you open a book with it installed (a new table that remembers what each import added). It is automatic. Saved CSV column mappings live in the book's settings, so nothing else changes in the book.
- GnuCash books are read the same read-only way as before; prices and share quantities are now read from them too.

## [0.53.1] - 2026-12-28

### What's new

- **Ask is safer when it records money.**
  - Ask only offers its create-and-record tools when your message looks like a request to record something, so a plain question about your spending keeps nearly all of the room for your attached files.
  - A payment or deposit to a closed or holding account is refused with a reason instead of being prepared.
  - A deposit with no income account named is prefilled with the account you usually use for that payer, and the card says so. With no history, Ask asks which account.
  - An account name with a colon in it, or a type that doesn't fit the kind of account (for example a checking account under Liabilities), is refused with the reason.
  - Pressing **Confirm** twice saves once.
- **Dashboard and Bills.**
  - Dashboard cards no longer each announce a loading line to screen readers; the Dashboard announces loading once.
  - A second payment you record from a Bills Grid cell for a month that is already paid is now linked to that recurring bill.
  - On a half-width Dashboard card, payee names wrap on two lines and the due date stays on one line.
  - Fewer database reads when the Dashboard lists the payments behind your recurring bills.
- **Data brokers.**
  - In the catalog review, a row that would clash with a broker already in your catalog is marked before **Apply**, not only a clash between two ticked rows.
  - When no Outlook account is connected, the Replies notice opens Business settings when the app's client ID is missing, and otherwise points to the Outlook account card on the same page.
  - The help explains that a Tavily answer of 403 is treated as an invalid key.
- **Help.** Ask's help and Getting started explain that a payment added in chat is not linked to a specific bill: it counts toward the payee's recurring bill in its own month, at any amount.

### Notes

- **Tests.** More tests cover the Ask recording tools, late fees, recurring-bill matching and the Dashboard, and the book upgrade steps are tested from an older book. Three tests that sometimes failed when the whole suite ran under load now wait correctly; one more retries while its cause is looked into.
- The website screenshots are re-captured with the whole sidebar list visible.

## [0.53.0] - 2026-12-27

### What's new

- **Recording a recurring bill's payment clears it.**
  - A recurring bill used to stay in **Bills to pay**, in **Recurring bills** for the month and on the **Bills Grid** until a payment within $5.00 of the expected amount turned up.
  - Now any payment to the bill's payee in the bill's month pays it, whatever the amount.
  - A payment you record from **Bills to pay**, the Dashboard or a Bills Grid marker remembers which bill and month it pays. It clears that bill even if you pay a few days early or late.
  - The Dashboard updates as soon as you save.
- **"Paid · usually about".** When a bill's payment differs from its usual amount, **Recurring bills** shows both, for example "Paid $87.12 · usually about $80.00". The old match tolerance setting now only decides when that note shows.
- **Pay next month's bill early.** **Bills to pay** also lists recurring bills due early next month (within 14 days), so you can record a payment before the month turns.
- **Ask can create accounts and add transactions.**
  - Ask the chat to create an account, for example a credit card under Liabilities with an opening balance.
  - Or ask it to add a payment, a deposit or a transfer between your own accounts.
  - It shows a card with every detail, warns about a possible duplicate, and saves nothing until you press **Confirm**.
- **Data broker replies.**
  - Each letter remembers its Outlook conversation, so a broker's reply is matched to its letter even when the reply drops the usual email headers.
  - **Found in Junk** stays after you leave the page.
  - **Confirm done** is offered for any reply matched to a letter, and it closes the letter and the reply together.
- **Catalog review.**
  - **Select all shown** skips groups you folded.
  - The search mentions state.
  - Two ticked brokers that would clash are marked before you press **Apply**.
  - The filter chips read "New brokers", "Changed contacts" and so on.
- **Smaller fixes.**
  - Dates read as dates in Time log, Donation expenses, the tracker import and Deposit matching.
  - An unavailable submit button can't submit its form.
  - The Dashboard's loading line is announced to screen readers.

### Notes

- **This version upgrades your book.** A new table links recurring-bill payments to their month. Installed Data brokers modules also gain two columns. As with every upgrade, the app backs up the book first.
- Payments recorded before this version are matched by month: any payment in the bill's month pays it.

## [0.52.0] - 2026-12-27

### What's new

- **Importing brokers from the registry list works again.** **Refresh catalog** on the **Brokers** page could fail with "Something went wrong" when you ticked only some of the changes: a newly listed broker could share a mailbox with a changed broker you left unticked, and the whole import stopped. Now each broker is checked on its own, a broker that clashes with another is skipped with the reason, the rest are saved, and the notice lists what was skipped.
- **A review that handles hundreds of brokers.** The catalog review has a search box (name, site, mailbox or state), filter chips with a count for each kind of change, **Select all shown** and **Clear**, a running "N of M selected" count, groups you can fold, and the state each broker is registered in. The **Apply** bar stays in view while you scroll.
- **Replies.** A reply that Outlook put in Junk is labelled **Found in Junk**. The local model sorts at most 20 replies per check, and the rest wait as **Needs review**, with a note saying how many. A reply the model judges done no longer stops its follow-up by itself: press **Confirm done** to close that letter. **Mark handled** alone keeps the follow-up.
- **Buttons that explain themselves.** Unavailable buttons such as **Send to me** without an Outlook account, or a Dashboard move that can't go further, can still be reached with the keyboard and announce why they're unavailable.
- **Dashboard.** Move buttons are larger. Cards show a short loading line while their figures load. Short cards fill their row. In the one-column layout you drop a card on its top or bottom half.
- **Smaller fixes.**
  - Metal prices finer than a cent show in full ($1.2345, not $1.23).
  - Securities and prices hides Quote symbol for metal products.
  - Customers hides the late-fee days when the rule is "No late fee".
  - The paused-schedule buttons are spaced, and a voided invoice's own page reads "Paused: this invoice was voided".
  - Dates read as dates on invoices, Replies, Letters, Sightings and the Dashboard.
  - Placeholders end with "…".
  - The Ask welcome no longer repeats "For example".
  - The retirement catch-up hint no longer ends with a doubled parenthesis.
  - **Send to me** on the Letters page offers **Connect again** when the sign-in has expired.

### Notes

- The book is not upgraded by this version.
- CSV exports also neutralise cells that start with a tab or a carriage return. Business PDFs come out byte-for-byte the same for the same invoice or estimate.
- Files you prepared with **Show file** for an email sent from your own mail program are marked emailed, so they can't be deleted by mistake.

## [0.51.0] - 2026-12-27

### What's new

- **Every Dashboard card shows when the app opens.** Some cards (such as Bills to pay and the module cards) used to stay hidden until you opened **Customize** and closed it again. They now appear as soon as their figures load.
- **Move cards left and right.** In **Customize**, drag a card's bar onto the left or right half of another card to place it before or after that card. Each card also has **Move left**, **Move right**, **Move up** and **Move down** buttons that work from the keyboard. A button that can't move a card says why. **Reset to default** now asks before it discards your layout.
- **A customer's own late fee.** The customer form has a **Late fee** section: turn on **Use this customer's own late fee** to give one customer a different percentage or flat fee and grace days than the business default.
- **Recurring invoices keep their day.** A monthly schedule that starts on the 31st now runs on the last day of shorter months and goes back to the 31st (Jan 31, Feb 28, Mar 31), instead of drifting to the 28th.
- **Voiding pauses the schedule.** When you void an invoice that a recurring schedule copies, the schedule pauses and the invoice shows "Paused: source invoice … was voided". **Resume schedule** lets you pick a new source invoice and the next run date.
- **Reminder emails name the invoice.** While you use the default subject, a customer reminder reads "Invoice INV-1 is 12 days overdue", or "Invoices INV-1 and INV-2 are overdue" for several.
- **Smaller fixes.** The invoice and estimate editors keep an archived customer selectable when you switch away and back. The time log shows "Counting unbilled entries…" instead of the previous customer's count while it updates. A business logo that isn't a valid image gives one clear message on invoices and estimates. The data-broker import wizard keeps **Import** off, and says why, when there is nothing to import.
- **Clearer screens.** The Metals page links to **Securities and prices** and labels products with **No own price**. Securities and prices explains why a metal product has no live price. A melt-value row names the missing spot price. The Replies page says when it is sorting with rules only because the local model can't be reached. "Not sent" letters have **Send to me**. A test send while another send is running says so, and an expired sign-in offers **Connect again**. A business test send goes to your send-as address when you have one.

### Notes

- The business tables of your book are upgraded the first time you open it (module version 4). Recurring schedules whose source invoice was already void are paused by the upgrade; open the voided invoice to resume or delete them. Another computer still on an older version opens the upgraded book read-only until it is updated.
- On a read-only book, document **Delete** and the schedule's **Pause**, **Resume** and **Delete** are unavailable, with the reason shown.
- Deleting an invoice or estimate file whose bytes another record also uses removes it from the list and keeps the file, and says so.

## [0.50.0] - 2026-12-26

### What's new

- **Send a test to yourself.** Every letter ready to send on the **Letters** page, every sample letter and follow-up, and the letter preview in the template editor have a **Send to me** button. It sends that exact letter to your own Outlook address, or to an address you type. The subject starts with "[Test]" and nothing is recorded: the letter isn't marked sent, the daily limit isn't used and no broker reply is expected.
- **Test a business email before the customer gets it.** The email review window has **Send to me** too. It sends the subject, message and PDF and Excel files as you've edited them, without marking the invoice or estimate sent or logging a reminder.
- **Delete invoice and estimate files you never sent.** The files list of an invoice or estimate has a **Delete** button on PDF and Excel versions that were never emailed. It removes the file from your archive folder and from the book, after you confirm. Files that went out by email show **Emailed** and can't be deleted.

### Notes

- From this version the app records which files each email sent. For files made earlier, only the ones that went out are kept: the newest PDF and Excel made by the time the invoice or estimate was sent, or an invoice reminder was sent. Every other older version, and every file of a draft, can be deleted.
- The business tables of your book are upgraded the first time you open it (module version 3). Another computer still on an older version opens the upgraded book read-only until it is updated.
- A file saved from another computer of a shared book that can't be found on this one stays listed; delete it from the computer that made it. Files you attached yourself are not affected.

## [0.49.0] - 2026-12-26

### What's new

- **Every day of the week on a timesheet invoice.** When an invoice or estimate has a period of up to 31 days and at least one line dated in it, each day you didn't enter shows as an empty dated row: on the invoice screen and on the printed PDF and Excel file. Nothing is saved for those rows and totals don't change.
- **Total quantity.** A **Total qty** row under the lines adds up every line's quantity (for example the hours for the week). It shows on the invoice screen, in the editor, and on the PDF and Excel file.
- **Write your own privacy letters.** **Privacy settings** has a letter template editor like the business email templates: a subject and a body with placeholders such as `{name}`, `{broker}` and `{date}` that you click to insert, and **Reset to default**. The body keeps one `{request}` block, the part that asks the broker to delete your records, and the reference that ties a reply to your letter always ends the subject. Without a template, letters stay exactly as before.
- **Your own data points.** Add custom fields (a label and a value) for the whole household in Privacy settings, or for one person on the **Family** page, and use them as placeholders. A person's field wins over a household field with the same name. Business email templates can now use your custom fields too: `{po_number}` from a field labelled "PO Number", taken from the invoice first, then the customer, then the business.
- **A preview for each person.** The template editor previews the letter for any family member and broker you pick. The **Letters** page now shows one section per person, with a sample letter for anyone who has nothing to send today.

### Notes

- Your text and custom values follow the same rules as the letter intro (no links, email addresses, header-like lines or legal claims), also once they are put together. If a person's letter would break them, that person gets the default letter and the page says so.
- Follow-up letters keep their standard wording.
- An invoice you already sent is saved as a new file version the next time you email or print it, because the layout changed.

## [0.48.0] - 2026-12-25

### What's new

- **Export to GnuCash, QuickBooks or TurboTax.** A new **Data › Export** page, next to Import. Pick a date range and the accounts to include, then:
  - **GnuCash:** **Export QIF…** writes a QIF file (accounts, categories and transactions with their splits) to load with **File › Import › Import QIF**. Your GnuCash book is never touched.
  - **QuickBooks Desktop:** **Export IIF…** writes your transactions and the accounts they use; with the Business module installed it also carries your customer list.
  - **QuickBooks Online:** **Export CSV…** writes one bank or card account as Date, Description, Amount for the bank-transaction upload.
  - **TurboTax:** **Export TXF…** opens the existing TXF export.
- **Nothing is dropped silently.** Investment and holding accounts are left out of these files, and the result lists each one with how many transactions were skipped.

### Notes

- QuickBooks invoices and payments are not exported yet; customers are. Names with accents may not import correctly in QuickBooks Desktop.

## [0.47.2] - 2026-12-25

### Improvements

- **Clearer messages.** When your email program can't be opened from an invoice, estimate or reminder, the email window now says so and suggests checking your default email app or copying the email; nothing is marked as sent. Letters that can't go out for lack of consent or an applicable privacy law say why. Unknown Outlook problems show one plain sentence.
- **Delete an undone statement import.** On **Statements**, an import you undid now has **Delete**: it removes the import from the history and deletes its archived file from the book's statements folder, unless another import uses the same file.
- **Under the hood.** Sightings and Privacy settings reject impossible dates such as February 30; one Install or Remove re-checks the module list one time fewer; help pages no longer list the same page twice.

## [0.47.1] - 2026-12-25

### Improvements

- **Replies find their letter more reliably.** fin-app now remembers the Message-ID of each removal letter it sends (from your Sent Items, with the sign-in you already have) and matches a broker's reply to it first; the letter's ref and the only-letter rule still apply when that is not available. Replies that land in **Junk Email** are read too.
- **Safer reply checks.** Only Microsoft's own authentication result on a reply counts, a lone DMARC pass no longer proves a sender, and hidden-text tricks in replies (`!important`, stray quotes) are handled like a browser would. When the local model's time for a check runs out, the rest are sorted by rules and the **Replies** page says so.
- **Import from data-broker-removal.** Imported letters keep the source's ref, so replies to letters sent by the other app match directly; a name-only match is shown as **Possibly a different person with the same name**; **Import** stays off when nothing would be imported; clearer messages for a folder with two households.
- **Safer screens.** A module page that fails shows a message with **Try again** instead of a blank screen; error messages on the Data brokers pages and in the email review window no longer show database text; **Privacy settings** waits for its card before showing Sightings and Delete all; a warning shows when the book looks like a cloud-synced copy that may also send letters.
- **Read-only books.** A module whose tables need an update is hidden on a book open read-only, and **Settings → Modules** says how to update it.
- **Under the hood.** Sightings writes are all-or-nothing per person; the Tavily search counts its size limit after trimming page text; the export reader refuses links; the Windows `windows` crate is updated to 0.101; one Install or Remove re-checks each module list once; help links both **Replies** and **Sightings**.

## [0.47.0] - 2026-12-25

### What's new

- **Modules bring their own tables.** A new book starts with only what every book needs. Installing **Business**, **Privacy (data brokers)** or **Investments** on **Settings → Modules** creates that module's tables, after a safety copy of the book. **Remove** still deletes nothing, and installing again brings everything back.

### Improvements

- **Module updates only for installed modules.** When a future version changes a module's tables, the change runs when you open a book that has the module installed, after a safety copy. A removed module is brought up to date when you install it again.
- **Read-only books.** fin-app also refuses to add a module's tables to a book that is open read-only.
- **Under the hood.** Editing transactions, the TXF export, shared Outlook connections, moving categories and the commodity checks now work in books without a module's tables.

### Upgrade note

- Opening a book in 0.47.0 adds a small table that records which module tables the book has; nothing else in your book changes, and every module keeps its data and its installed or removed state. A safety copy is made first.
- After that, older versions of fin-app (0.46.0 and earlier) open the book read-only and ask you to update. A new book made in 0.47.0 also opens read-only in older versions, and their module pages may show errors there.

## [0.46.0] - 2026-12-25

### What's new

- **Install or remove modules per book.** **Settings** has a new **Modules** tab listing **Business**, **Privacy (data brokers)** and **Investments**, each with **Install** or **Remove**. A module that is not installed shows nothing in the app: no sidebar group, pages, Dashboard cards, settings page, register actions, category settings or Ask tools. **Remove** asks first and deletes nothing; install the module again and its data is back. Bills and Receipts are always present.
- **Modules follow your book until you choose.** Until you press **Install** or **Remove**, a module counts as installed when the book already uses it (a business, a brokerage or retirement account or metal product, or a household member), so existing books look the same after the update. Your choice is saved in the book.
- **Each module has its own settings page.** Module settings moved out of the main **Settings** page into the module's sidebar group: **Business settings**, **Investments settings** (accounts, live prices and Retirement) and **Privacy settings** (data brokers, Sightings and **Delete all Data brokers data**). On **Settings → Modules**, **Settings** next to an installed module opens its page, and links such as **Turn on in Investments settings** and **Retirement settings** go straight there.

### Improvements

- **Data brokers settings.** The **Turn off Data brokers** button is replaced by **Remove** on the Modules tab; **Delete all Data brokers data** is now on **Privacy settings**.
- **Investment transactions in the register.** Duplicate stays off for buys, sells and other transactions with share or metal quantities, also when Investments is not installed; editing or deleting one without the module installed shows why it is refused.
- **Under the hood.** The code of Business, Privacy and Investments now lives in separate modules, so each can be added or removed without touching the rest of the app.

### Upgrade note

- Nothing in your book changes when you open it in 0.46.0. A module you remove in 0.46.0 still shows in an older version of fin-app on the same shared book.

## [0.45.0] - 2026-12-24

### What's new

- **A Dashboard you can arrange.** The Dashboard opens with the figures that matter at a glance: **Cash available**, **Credit cards owed**, **Spent so far** and **Income so far** compared with the same days last month, and **Overdue bills**. Below them are **Bills to pay**, **Where the money went** (your top spending categories), **Recurring bills** for the month with how many are paid, and the cards of your modules. Click **Customize** to drag widgets by their bar or use their arrows, make them wider or narrower, hide them, or **Reset to default**. Your layout is saved on this computer. A month stepper replaces the year, month and tolerance boxes; the recurring bills setup sits in a section at the bottom.
- **Bills to pay.** The Bills Grid, Payments and the Dashboard list overdue bills of any year and bills due in the next 14 days, including recurring bills with no matching payment yet, with what is left to pay. **Open bill** or **Find payment** opens the bill (switching the grid to its year), and **Record payment** opens the payment form with the payee and amount filled in. Grid cells with an overdue bill are tinted red.
- **Metals valued by spot + premium.** In **Edit product**, **Value by** has a third choice, **Spot + premium**: melt value plus a premium you set, in dollars per piece or a percent of melt, so the value follows the live spot price. A negative premium gives what a dealer would pay you.
- **Check price at a dealer.** **Check price** on a metal product opens APMEX or JM Bullion's search, or the dealer link you saved for the product, in your browser. The price you type is saved with the dealer's name and date, and **Your price** shows where it came from and how old it is, marked **Old** after 7 days. fin-app never reads a dealer's site itself.
- **Record a metal purchase from its product.** Each row under **Products** on Metals shows the pieces you hold and your latest price, with **Record purchase** (enter what you paid) and **Check price**. The header button is now **Record purchase**, and it tells you when a location or product has to be added first.

### Improvements

- **A shorter sidebar.** Sidebar groups open and close; Overview and Books start open, the group of the page you are on always opens, and your choice is remembered. **Help** and **Settings** stay at the bottom without scrolling.
- **Clearer reconciled transactions.** A transaction that is reconciled in another account now shows a lock in the register, and **Delete** says right away which account it is reconciled in instead of failing after you confirm.
- **Overdue means overdue.** On the Dashboard, a recurring bill due later this month counts as due, not overdue.
- **The metal product dialog scrolls in one place,** with its scrollbar beside the fields instead of over them.

### Upgrade note

- Opening a book in 0.45.0 updates it so metal products can be valued by spot + premium and keep a dealer link, and typed prices can keep the dealer's name. Your products and prices stay as they were. An older version of fin-app opens a book updated by 0.45.0 read-only.

## [0.44.0] - 2026-12-24

### What's new

- **Refresh the broker catalog.** **Brokers** has a **Refresh catalog** button and shows when the catalog was last updated. The button fetches the current list of registered data brokers from the California, Oregon and Texas state registries (gary23w/f-ck_data_brokers) and opens a review window: brokers that are **Added**, **Registered again**, **No longer registered**, and brokers whose mailbox or opt-out page **Changed**, each with a checkbox. Nothing is written until you click **Apply**; **Cancel** changes nothing. A changed mailbox or opt-out page of a broker you already have is never ticked for you (a broker that is registered again is ticked, with its new contacts shown), and a mailbox on another domain than the broker's site is flagged.
- **No longer registered.** A broker that left the registries stays in the list, tagged **No longer registered**, so old letters and replies keep its name, but it gets no new letters.
- **Nothing is dropped silently.** **Not imported** in the review window lists every registry row that was merged into another or skipped, with the reason. The hand-checked people-search sites are never changed.
- **The refreshed catalog is saved in your book**, so a shared book shows the same list on every computer. fin-app never refreshes by itself.

## [0.43.0] - 2026-12-24

### Improvements

- **Removal letters list your email addresses.** A first removal letter now gives the person's email addresses after their name and places, so a broker can find records kept by email. A letter still never includes a birthday, phone number, street address or ID. These letters follow the open-source project [gary23w/f-ck_data_brokers](https://github.com/gary23w/f-ck_data_brokers).
- **A firmer answer when a broker asks for more details.** The follow-up now declines to give more personal information, asks the broker to use the details already sent and what it already holds, and asks it to offer another way to verify by email if it truly needs one.
- **Letters only for adults acting for themselves.** The Guardian consent choice is gone, so the app no longer writes letters for children. The Family page offers Myself, Agreed and Skipped.

### Upgrade note

- Opening a book in 0.43.0 updates it: anyone marked **Guardian** becomes **Skipped**, and their letters that were waiting to be sent are marked not sent ("this person is skipped"), so they never go out. Letters already sent stay as they were. Importing from data-broker-removal brings a guardian person in as Skipped, with the reason shown. An older version of fin-app opens a book updated by 0.43.0 read-only.

## [0.42.1] - 2026-12-24

### Improvements

- **Help for the Ubuntu store copy.** A new help topic, **The Ubuntu store copy**, lists the three permissions the store copy keeps off (the password store, USB and other drives, and locking an encrypted book when the computer sleeps), how to turn each one on in App Center or a terminal, and how to update now. The message about a missing password store and the store note under **Check for updates** in **Settings** now point to this topic instead of showing the commands.
- **Plainer store listing.** The Ubuntu store description now says what fin-app does, and leaves the commands to the help topic.

## [0.42.0] - 2026-12-23

### What's new

- **Save to share in the sidebar.** For a shared book, the save status and **Save to share** sit at the bottom of the sidebar instead of a strip across the top of every page. Warnings that stop saving (read-only, another computer took over, a conflict, the shared folder can't be reached) still show at the top.
- **Invoices in their own tab.** Clicking an invoice in **All invoices** opens it in its own tab, like an account register, so the list keeps its filters. The invoice's **Lines** table now ends with the total quantity and amount.
- **Invoice numbers that follow yours.** In **Business settings → Invoices & estimates**, **Match my existing invoice numbers** works out the number pattern from your most recent invoice number and its date, and carries on counting from it. **What the tokens mean** explains each part of a pattern.
- **Email templates as a list.** The **Email** tab lists the invoice, reminder and estimate emails. Double-click one to edit it with a preview filled with sample values, and insert placeholders with a click.
- **Send as an Outlook alias, and test the connection.** Both Outlook connections (Business and Data brokers) can send from an alias of the signed-in account. **Test connection** checks the sign-in without sending, and **Send test email** can go to any address you type.
- **Receipts edit in a window.** Clicking a receipt (or **Edit**) opens it over the list, so you no longer scroll past a whole year of receipts.
- **Clearer business categories.** Business reports name categories without the leading "Expenses:". The category form and the help explain that a category counts for a business only when its **Purpose** is that business.
- **Settings sections down the side.** Settings lists its sections on the left, so every section stays in view, Data brokers included.
- **Sightings search more.** Sightings also search a person's other names (one search each, by name and state) and add a search worded like a people-search listing. A page on a site that is not on fin-app's broker list is shown as **Unlisted site (possible data broker)** when the search result's title and snippet name the person and read like a people-search listing. After **Search now**, **Searches sent to Tavily** lists every search with what came back, what was on broker sites and what was kept.
- **Not this person.** A wrong sighting can be marked **Not this person**: it moves to a list under the person, later searches skip it, and **Restore** brings it back.
- **Turn off or delete Data brokers.** **Settings → Data brokers** can turn the module off (its pages are hidden, nothing is deleted) or delete all of its data after a backup.
- **Family addresses typed your way.** An address can be written without commas and with the state as a code or a full name, for example 42 Birch Lane Oakmere WA 99999.

### Upgrade note

- Your book upgrades to schema 43: it adds an optional "send as" address to the Outlook connections and a table for sightings marked Not this person; existing data is kept. Sightings now also send each person's other names to Tavily; the notice in **Settings → Data brokers** says so.

## [0.41.0] - 2026-12-23

### What's new

- **fin-app in the Ubuntu store.** fin-app is packaged as a snap for the Snap Store, so it can be installed from the Ubuntu App Center (first on the edge channel, then stable). The `.deb`, AppImage and `.rpm` installers stay as they are.
- **Store copies update from the store.** In a copy installed from the store, **Settings → Updates** says the store updates it; fin-app does not download updates itself there.
- **Permissions to turn on in the store copy.** The store copy keeps sign-ins, API keys and the key of an encrypted book in your password store only after `sudo snap connect fin-app:password-manager-service`; books on USB and other drives need `sudo snap connect fin-app:removable-media`, and locking an encrypted book when the computer sleeps needs `sudo snap connect fin-app:login-session-observe`. The message about a missing password store names the first command.

### Upgrade note

- Nothing changes for copies installed from GitHub. A copy installed from the store keeps its own settings in `~/snap/fin-app/common`, so on first start you choose your book again; keep the book outside that folder, because removing the snap deletes it.

## [0.40.0] - 2026-12-23

### What's new

- **Sightings (optional).** **Sightings** shows where the consenting adults in your household are listed on data broker sites. It is off until you turn it on in **Settings → Data brokers**, and it needs your own Tavily API key. Only then does fin-app send a person's name, city and state to Tavily, an outside search service, and only when you click **Search now**. Children, dependents and people marked Skipped are never searched. The key is kept in your computer's password store.
- **Seen, Gone and Back.** Each listing is saved as its address and a label (Possible, Likely or Confirmed); the text of the pages is used to judge a match and is never kept. After a letter was sent to a broker, a Likely or Confirmed listing that two searches in a row no longer find is marked **Gone**, and **Back** if it returns. These are labels only; they change nothing else.
- **Import from data-broker-removal.** On **Family**, **Import from data-broker-removal** reads the export folder of the standalone project and shows a full report first: the people, settings and letters it would add, and everything it leaves out with the reason. For a person already in your book you choose to keep, replace or add. The ledger's letters come in as sent letters, and importing the same folder again adds no letters twice.
- **Replies fixes.** A reply that failed its sender check no longer counts as proof from the broker; hidden text in broker mail is handled more safely; a closing reply sorted by the local model no longer cancels a follow-up, only one the rules sorted from a proved sender; the note shown when the model fails now names **Settings → AI assistant → Ask model**.
- **Help.** The **Data brokers** help topic explains sightings, the Tavily key and the import.

### Upgrade note

- Your book upgrades to schema 41: it adds tables for sightings and for imports; existing data is kept. Sightings are off until you turn them on, and nothing is sent to Tavily without a key and your confirmation of the notice.

## [0.39.0] - 2026-12-23

### What's new

- **Replies page.** **Replies** reads your Outlook inbox for answers from data brokers when you open it and when you click **Check replies**. Each reply is sorted (done, needs more information, confirmation link, refused, no record, acknowledged, automatic reply or needs review) and tied to the letter it answers when that is clear. Only the Inbox is read, so check Junk for broker mail. Replies that could not be tied to one letter appear under **Not matched to a letter**.
- **Confirmation links you open yourself.** When a broker asks you to confirm by link and the mail was proved to come from that broker, **Open confirmation link** shows the link's site and asks before opening it in your browser. fin-app never opens a link on its own.
- **Follow-ups.** **Letters** lists letters that are past their answer date with no closing reply from the broker. **Send follow-ups** asks you to confirm, sends one follow-up per letter on the same thread, and respects the daily cap. A reply that was not proved to come from the broker never cancels a follow-up.
- **Clearer messages.** Sign-in and sending problems now read as plain sentences, and a letter that may have been sent counts toward the daily cap.
- **Help.** The **Data brokers** help topic explains replies, links, follow-ups and signing in again.

### Upgrade note

- Your book upgrades to schema 40: it adds a table for broker replies, lets the letter record hold follow-ups, and remembers when replies were last checked; existing letters are kept. The Data brokers sign-in asks once more, with **Sign in again**, so fin-app can read replies; a work or school Microsoft account may need Mail.Read added to the app registration. Business email is unchanged and does not read mail.

## [0.38.0] - 2026-12-23

### What's new

- **Data brokers module.** Ask data brokers to delete your household's personal information. Add the people in your household, choose each person's consent (a person with consent none is skipped), and every registered broker with a privacy mailbox is on by default; turn any off on **Brokers**.
- **Letters you can read first.** **Letters** shows every letter before it is sent, with the law it cites when one applies. **Send** asks you to confirm, and a daily cap (**Settings → Data brokers**, 1 to 50, default 10) limits how many go out in a day.
- **Sent through Outlook, kept in the book.** Connect Outlook on the Letters page. Each letter is recorded, letters that failed appear under **Not sent** with **Send again**, and a letter that may already have been sent says so first.
- **Help.** The **Data brokers** help topic explains the module. Reading replies and follow-ups are not done yet and come in a later version.

### Upgrade note

- Your book upgrades to schema 39; the change only adds tables. The module appears once you add a member from **Settings → Data brokers**. The book holds the module's Outlook sign-in and the members' details, so anyone who can read the book can see them and send as that account.

## [0.37.0] - 2026-12-22

### What's new

- **Encrypt your book.** **Settings → Security → Encrypt this book…** turns your book into an encrypted file that only opens with your passphrase, a printed recovery key, or a key this computer remembers. The wizard checks that your passphrase is strong, has you print and confirm a recovery kit, and checks the encrypted book before it replaces the old one.
- **Unlock and lock.** A computer that remembers the book opens it without typing. Otherwise fin-app asks for the passphrase, offers this computer's recovery copy when there is one, and after three wrong tries the recovery key. fin-app locks after 15 minutes without activity, when the screen locks and when the computer sleeps; the **Security** tab sets the time (1 to 60 minutes, or never), locks now, changes the passphrase, turns the recovery copies on or off and forgets this computer.
- **Shared books stay shared.** An encrypted shared book opens on your other computer with the passphrase, because a small **fin-app.db.keys** file travels with it. Saving, conflict copies and closing work the same way, also while the app is locked.
- **Help.** The **Backups and shared books** help topic explains encryption, the recovery kit and the lock.

### Upgrade note

- This version does not change a plain book. Encrypting is your choice. Encrypt a shared book only after every computer that uses it runs 0.37.0 or newer; an older fin-app cannot open an encrypted book. The wizard keeps an unencrypted copy (**fin-app.db.plaintext-premigration**) and your older backups stay unencrypted; delete that copy once the encrypted book opens everywhere.

## [0.36.1] - 2026-12-22

### What's new

- **Reopen a closed brokerage.** **Portfolio** lists **Closed brokerages**, each with **Reopen**, and stays available while you only have closed ones.
- **Clearer retirement values.** The **Retirement** page column now reads **Value (incl. cash)**, and changing a transaction's date in the register moves its retirement tax year with it.

### Fixes

- **Statement import.** A withdrawal printed as "-45.00" or "(45.00)" in a Withdrawals column stays a withdrawal; a row-shaped or zero-amount summary line above a statement's table is shown as unread instead of becoming a transaction; an "Ending Balance Adj" line is no longer taken as the closing balance, while ordinary wording such as "Ending Balance this Statement" still is; a page subtotal under the last row no longer fails the check; and an import whose lines do not add up to the closing balance is refused unless you confirm it. Characters a PDF cannot map are shown as unreadable instead of dropped.
- **Books from a newer version** are opened without being changed on disk.
- **Accounts and entities.** A renamed account updates on every open page; Reconcile is disabled on a read-only book with the reason; folders that are not at the top level can be a parent; an account path typed without spaces around ":" is recognised; dialogs open without an old status message; the dark theme's borders are easier to see.
- **Ask and proposals.** A change that depends on one you rejected says so; the card shows the saved title; a new payee name reuses an existing payee with the same name.
- **Investments.** A metal product valued at your own price says "No price" when it has none; the Yahoo Finance futures label is consistent; Securities and prices tells live and typed prices apart correctly.
- **Statements and OCR.** The Cancel button is labelled for screen readers with what it cancels, a reading that finishes after Cancel is ignored, and a choice of account you made is kept when you read again.

### Improvements

- Updated dependencies: rusqlite 0.44, printpdf 0.13 (PDF output unchanged), windows 0.62, nvml-wrapper 0.13, Tauri 2.13.1, tokio 1.55, jsdom 31, @vitejs/plugin-react 6, vite 8.4, eslint 10.17, and the GitHub Actions used to build and release (including tauri-action 1.0).
- The app bundle now ships the PDFium licence text; the website shows the investments features with new screenshots.

### Upgrade note

- This version does not change your book; computers that share a book can update one at a time.

## [0.36.0] - 2026-12-22

### What's new

- **Current prices you can see.** **Portfolio** now opens with a **Current prices** strip: each security you hold and gold, silver, platinum and palladium spot, with the latest price, the change since the previous stored price, where it came from and when. The **Metals** page has the same strip for the four metals with its own **Refresh prices** button, the dashboard has a **Market prices** card, and **Securities and prices** always shows each security's latest price and its date.
- **All four metals, held or not.** When live prices refresh on a book you can edit, fin-app starts tracking any metal spot it doesn't track yet, so all four always have a price. A metal that isn't tracked yet says **Not tracked yet** and has a **Track** button. With live prices off you see your last saved prices and a **Turn on in Settings** link.
- **Your price for a metal product.** On **Metals**, **Your price** sets a product's own price right there. A metal product can no longer be given a live price source, so a refresh never stores a spot price as a product's own price.
- **Delete or close a brokerage.** On **Portfolio**, an empty brokerage can be deleted for good. One with history can be closed: it is hidden and its history is kept. Closing waits until its holdings and cash are sold or moved.
- **Fixes.** The metal product dialog no longer scrolls sideways in a small window, and the **Metals** page fits a narrow window better. A price answer without a currency is now read as US dollars instead of being dropped, a CNBC symbol it doesn't know is reported as not found, and the leftover key from the old Alpha Vantage service is removed from this computer's password store. Retirement: editing a contribution or withdrawal on an investment page so it moves into another year updates its tax year, changing the limits year in **Settings → Retirement** keeps the rate and birth year you were typing, a SEP personal contribution no longer repeats the employer's over-limit warning, and "1 holding has no price" reads correctly. **Ask** no longer picks an account when the name you typed matches more than one.
- **Help.** The **Investments** help topic explains current prices, **Your price**, deleting and closing a brokerage, and the limits of the retirement figures.

### Upgrade note

- This version does not change your book; computers that share a book can update one at a time.

## [0.35.0] - 2026-12-22

### What's new

- **Precious metals.** Track gold, silver, platinum and palladium under **Investments → Metals**. A product has its metal, form, fineness (typed as 0.9999 or 999.9) and fine weight in troy ounces or grams, plus an optional series, mint, country and year. **Start from a common product** fills the fields for a well-known coin or bar, and every field stays editable. Buy pieces, type spot prices (or let live prices fill them in), and see each holding's melt value: pieces × fine ounces × spot price.
- **Storage places.** Add the places you keep metal, such as a home safe, a bank box or a depository. A buy can be **Paid from** another account, and you can move pieces between places; a move is not a sale, and the pieces keep their date and cost.
- **Premium over melt.** Each lot shows what you paid above its melt value on the day you bought, when that day's spot price is known. Without a spot price for that day it shows a dash, not zero.
- **Metals page.** One page shows the spot prices, your totals by metal and by place, each holding's lots and premiums, and the products that still need details. A numismatic piece can be valued at **My prices** instead of melt value. The **Collectible** flag is kept as data for a later capital gains report; fin-app keeps records and does not give tax or investment advice.
- **Help.** The **Investments** help topic now explains precious metals and corrects two lines about retirement contributions (the prior-year default and deadline warning are for personal contributions only, and **Over limit** is the status of a limit).

### Upgrade note

- This version upgrades your book (it adds metal product details), so every computer that shares a book needs 0.35.0.

## [0.34.0] - 2026-12-22

### What's new

- **Retirement accounts.** The new **Retirement** page under **Investments** lists your retirement and HSA accounts. Record a contribution with a tax year, or mark a paycheck you entered in the register as a **Paycheck deferral**. Record employer contributions, which come in as income to the account. Record withdrawals by type (**Qualified withdrawal**, **Early withdrawal** or **Required minimum distribution**), and roll money between accounts in cash or in shares; a rollover is not income and does not count toward a limit.
- **Contribution limits.** Limits are editable in **Settings → Retirement** and are seeded from IRS figures for 2025-2027. Catch-up amounts follow the birth year you set, and the HSA limit follows its coverage for the year. Progress warns when you are over a limit or past the deadline and never blocks you from saving.
- **Tax treatment and after-tax estimate.** **Retirement** adds up your accounts as **Taxable**, **Tax-deferred** and **Tax-free**, and, once you enter an assumed tax rate in **Settings → Retirement**, shows an estimate of the value after tax. It is an estimate at your rate; fin-app keeps records and does not give tax advice.
- **Help.** The **Investments** help topic now explains retirement accounts.

### Upgrade note

- This version upgrades your book (it adds contribution limits and retirement records), so every computer that shares a book needs 0.34.0.

## [0.33.0] - 2026-12-22

### What's new

- **Live prices.** fin-app can now fetch prices for you instead of you typing each one. Stocks, ETFs and mutual funds get each weekday's closing price from Yahoo Finance after the market closes (after 8 PM Eastern), with CNBC as the backup and Tiingo only if you add its key; gold, silver, platinum and palladium get spot prices from goldprice.dev, at most every 15 minutes, with Yahoo Finance futures as the backup (a futures price can differ slightly from spot). No keys are needed. Live prices are off until you turn them on.
- **Free, unofficial sources.** The default sources are free public quote services that fin-app does not control. They can change or stop working; when that happens, typing a price still works.
- **Turn them on in Settings.** In **Settings → Investments → Live prices**, tick **Get live prices on this computer**. A Tiingo key (used after Yahoo Finance and CNBC) and a goldprice.dev key (raises the free limit) are optional: click **Save key** for each. Keys are kept in this computer's password store and are never shown again. Each computer has its own switch and keys.
- **Choose what each security uses.** On **Investments → Securities and prices**, each security has a **Live price** (Off, or the service) and a **Quote symbol** (the ticker, or XAU, XAG, XPT or XPD for a metal). New securities start with Yahoo Finance (metals with goldprice.dev) while live prices are on for this computer, and Off otherwise; securities you added in 0.32.0 start Off, so turn on the ones you want.
- **Private and inside the free limits.** Only the ticker or metal symbol leaves your computer. fin-app keeps each service inside its free limits and pauses it when a limit is reached; **Settings** shows how much of each limit is used. A symbol a service doesn't know is tried at the next service, and again after the next close, or the next day for a metal.
- **Refresh prices.** The **Portfolio** page refreshes prices when it opens and every 15 minutes while it stays open, and **Refresh prices** asks right away. A line on the page says what was updated, what could not be and why, and names a metal priced from futures.
- **Your prices still win.** A price you enter yourself is never replaced, and it is used over a live price for the same date.
- **Out-of-date prices.** When prices can't be refreshed (offline, a limit reached), the last known price is kept and marked **Stale** on **Portfolio** and **Securities and prices**, and the dashboard's Portfolio card says how many prices are out of date.
- **Shared books.** Only the computer that has a shared book open for editing fetches prices. A book opened read-only never does.
- **Help.** The **Investments** help topic now explains live prices.

### Fixes

- **Ask finds your accounts.** Ask now finds an account given by its name or its full path, and lists the closest accounts when it is unsure, so it can record a transaction from any of your bank accounts.
- **Ask question box stays in view.** The Ask question box stays visible at the bottom while you scroll the conversation.

### Upgrade note

- This version upgrades your book (it adds the new price sources), so every computer that shares a book needs 0.33.0.

## [0.32.0] - 2026-12-22

### What's new

- **Investments.** A new **Investments** group in the sidebar tracks brokerage accounts, stocks, ETFs and funds. Start from **Settings → Investments → Add brokerage account**; the group appears once a brokerage account exists. Each brokerage account gets a **Cash** account for money moving in and out, and one account for each security you hold.
- **Portfolio.** **Investments → Portfolio** lists each brokerage account's holdings with shares, cost basis, last price and its date, market value and unrealized gain, with totals. A holding with no price shows **No price** and is left out of the totals. Click a holding to see its open lots (date bought, shares, remaining cost) and its transactions.
- **Record trades and income.** **Buy** and **Sell**, and under **More**: dividend, interest, reinvested dividend, capital gain distribution, return of capital, split ("2 for 1"), fee and transfer to another brokerage account. Shares and prices are typed as decimals and stored exactly, to as many places as the security allows (six by default).
- **Lots and gains.** A sale uses the oldest shares first unless you choose the lots, or average cost for a mutual fund in an account set to it. The gain is posted when you sell: long term when the sale is after the one-year anniversary of the purchase, short term otherwise. Gains in retirement accounts go to their own income account. Editing or deleting an earlier trade recalculates the lots and gains that follow.
- **Edit any investment transaction** from its holding, or from the register for trades that move shares. An edit saves the transaction again, so its cleared state starts over and a receipt linked to it needs linking again. The register shows **Shares**, **Price** and **Share balance** for a holding account.
- **Securities and prices.** **Investments → Securities and prices** adds stocks, ETFs, funds and others, and records the prices you enter by date. Live prices from online services come in a later version.
- **Dashboard.** A Portfolio card shows market value and unrealized gain once you have a brokerage account, and counts holdings that have no price yet.
- **Help.** A new **Investments** help topic explains set-up, trades, lots and cost basis. fin-app keeps records; it does not give tax advice.

### Upgrade note

- **This version upgrades your book** (it adds places for securities, share quantities, prices and lots; existing transactions are unchanged). Once it has opened a shared book, the other computers need this version too before they can edit it; until then they open it read-only. Update every computer that uses the shared book.

## [0.31.0] - 2026-12-21

### What's new

- **Personal and business insurance policies.** A policy now says whom it **Covers**: you personally (home, auto, life, health) or a business. The **Insurance** page shows a **Covers** column, and the **All**, **Personal** and **Business** buttons filter the list. Policies you already have count as personal; change one with **Edit**.
- **Ask reads your policies in full.** Searching your documents used to give the assistant only a short passage, so it could not see whole coverage terms. It now reads the matching pages in full and can quote limits, deductibles, exclusions and conditions with their file and page.
- **Help for a new account.** **New account** now explains where an account goes: checking, savings and cash under Assets (subtype Bank for checking), credit cards and loans under Liabilities, spending categories under Expenses and earnings under Income. Under **Parent**, a line says what the chosen type holds, and after saving you enter the starting balance with **Opening balance**.

### Fixes

- **Separate payments to one payee in the same month.** A payment file always joined the month's existing bill, so two separate payments and their files ended up on one bill. When you upload a payment, **Bill** now offers **A new bill**. On a bill that already holds both, open it and use **Move to** next to a payment or file to give it a bill of its own or move it to another bill of the month. When a month has several bills, buttons at the top of the bill switch between them, and **Upload file** adds to the bill shown.
- **Click one payment at a time on Bills.** When a month's cell holds several payments, each payment is now its own link. Clicking one opens the bill it belongs to; a payment that no bill holds yet opens with **Link to this bill** and **Link to a new bill**, so each payment gets its own bill and files. **All payments** under them opens the whole cell as before.
- **Delete a bill.** A bill has a **Delete bill** button next to **Edit bill**, for a bill made by mistake. Its files are deleted from the bills folder too and its payments are unlinked; the transactions stay in your books. The confirmation says what goes.
- **Find payment works on a bill with no amount.** A bill without an amount due or a payment file, such as one made with **A new bill**, got no suggestions, and **Find payment** said "No matching payments found". It now suggests the payee's unlinked payments from the bill's month (or its dates, when set), nearest first, as guesses to confirm.
- **Link manually is easier to use.** The window now starts with only the bill's payee (matched by payee, by the name on the statement, or by a memo that names it) in the bill's month, closest date first, with the amount due marked and listed first. Buttons switch to **All payees** and to **3 months**, **12 months** or **Custom** dates, a **Search** box narrows by payee, memo, account or amount, and a count says how many payments match and how many other payees' payments are hidden. The list scrolls inside the window instead of the whole page.
- **A blank Transfer no longer blocks saving.** In the register, a row with no **Transfer** is now saved to **Uncategorized**, so you can sort it out later. Hover over the **Transfer** heading to see what it means: the other side of the transaction, such as a category like Groceries or another account.

### Upgrade note

- **This version upgrades your book** (it adds whom each insurance policy covers). Once it has opened a shared book, the other computers need this version too before they can edit it; until then they open it read-only. Update every computer that uses the shared book.

## [0.30.0] - 2026-12-20

### What's new

- **Open a shared book from Settings.** **Settings → Shared book** now has **Open a shared book…** and **Switch to a local book…**, whether the open book is local or shared. Pick the folder, confirm, and fin-app closes the current book (saving a shared one to the share first) and opens the other one, with no restart. If **Move book to shared location…** finds a book already in that folder, it offers **Open that shared book instead**.
- **Reopen your last shared book.** fin-app remembers the last shared book on each computer. The first screen and **Settings → Shared book** offer **Reopen shared book** with its location, so you never have to edit a settings file to get back to it.
- **Settings travel with the book.** The default year, backup settings (on or off, how often, how many to keep, and when the last backup ran), and the theme and density are now saved in the book, so every computer that opens it uses the same ones. Outlook's application ID and connected accounts, in the book since 0.27.0, now come only from the book, never from a copy kept on one computer. The book location, the AI assistant settings and the window size stay on each computer. The first time this version opens a book, it copies that computer's current settings into it; after that the book's settings win. A book opened read-only never changes them.

### Fixes

- **A shared book replaced outside fin-app no longer overwrites your work.** If the shared `fin-app.db` was replaced by another file (for example, a backup copied over it), opening the book used to replace this computer's copy without a word. fin-app now keeps this computer's last saved copy in the shared folder's `conflicts` folder first (or on this computer if the share can't be written), and the status bar says where. A normal hand-over between computers does not do this: fin-app now writes a small `fin-app.db.lastwrite.json` file next to the book after each save so it can tell the two apart. Don't delete that file.
- **Two bills from one payee in the same month.** When a payee bills you twice in a month (two statements on different days), uploading the second statement used to replace the first one's amount due, due date and statement date. Each statement now becomes its own bill: the month's cell on **Bills** shows both, each with its own status, the panel under the grid has a **Bill** button for each, and uploading a payment for that month asks which bill it pays (it picks the one whose amount matches). A statement with the same date as an existing bill still joins that bill.
- **Card purchases no longer make a new payee every time.** A card statement line often reads like `Shop.com*7Q2XK91 City ST`, with a new reference on each charge, and importing used the whole line as a new payee, so one shop ended up as many payees that came back after you deleted them. Import now names a new payee after the shop part before the `*` (or after it for tags such as `SQ *` and `TST*`), and a line now matches the payee you already have for that shop, such as **Shop** or **Shop.com**, whatever reference and place follow.
- **Find and merge those copies in Manage Entities.** **Only possible duplicates** now also lists payees whose names differ only by that reference and place, or by an ending such as `.com`, `Inc` or `LLC`, so you can merge them into the one to keep. Typing in **Search payees** now finds any active payee, not only those with transactions in the period shown, so a payee whose transactions you moved elsewhere can still be found and deleted.
- **"Choose another book" asks first.** On the screen shown while a shared book opens, **Choose another book** now asks before leaving the shared book, and the book can be reopened later from the first screen or Settings.

### Upgrade note

- **This version upgrades your book** (it adds a place for the shared settings and lets a payee have several bills in one month). Once it has opened a shared book, the other computers need this version too before they can edit it; until then they open it read-only. Update every computer that uses the shared book.

## [0.29.0] - 2026-12-20

### What's new

- **Split a scan that holds several receipts.** Scanned a stack of receipts into one PDF? **Add Receipts…** now opens a window for any PDF of more than one page. It shows each page with a picture and a **Starts a new receipt** tick where fin-app thinks a receipt begins (a new receipt on each page, unless the page has no date and the receipt before it has no total yet, like a long receipt over two pages), and the merchant, date and total it read for each receipt. Change the ticks and click **Save receipts**: each receipt is saved as its own PDF, filed by its own date and merchant, and can be linked to its own transaction. Your scanned file is not changed. Click **Keep as one receipt** to store the PDF whole, or **Skip this file**. Adding the same scan again does not store the receipts twice.
- **Several receipts on one page.** If you laid several receipts on the scanner at once, click **Several receipts on this page** and drag a box around each one, or click **Side by side** or **Top and bottom**. When fin-app can tell the receipts apart from their text, the boxes are already drawn, and a one-page PDF like that opens the window too. Each box is saved as its own receipt: a PDF of just that part of the page, with the merchant, date and total read from the text inside the box.
- **Photos of several receipts.** A JPG or PNG photo of several receipts opens the same window when fin-app can tell them apart, and each box is saved as its own picture.
- **Split a receipt you already added.** Select a receipt whose file holds several receipts and click **Split into Several Receipts…**, for example a scan whose receipts were not found or a PDF you kept as one. The receipts you mark replace it in the list; the original file stays in the folder. A receipt linked to a transaction must be unlinked first.
- **Receipt files are named after the receipt.** A new receipt's file is named after the payee it matched (or the merchant read), for example `2026-04-02 Blue Heron Cafe.pdf`. When you fix the merchant, payee, date or business and click **Save Receipt**, the file is renamed to match and moved to that business and year folder. An existing file is never overwritten; a second file with the same name gets ` (2)`.
- **Tidy up payees on Manage Entities.** Archived payees now leave the **Payees** list; tick **Only archived payees** under **Filters** to list only the archived ones, and **Unarchive** one to use it again. On **Categories** and **Accounts**, **Show closed categories** and **Show closed accounts** are now **Only closed categories** and **Only closed accounts**: they list only the closed ones instead of adding them to the list. A payee's details say what still uses it, for example "Used by 12 transactions · 2 bills", or that nothing does and it can be deleted. Tick **Only possible duplicates** to list active payees that share a name (capitals, spaces and punctuation ignored), so you can merge the copies.
- **Upload several bill files at once.** In **Upload bill file**, **Choose files** now picks several files, and you can drop files on the window too. Each file is listed with its own kind (a name with "payment" or "confirmation" starts as a payment confirmation), and you change the kind in its row. Click a file to check its month, year and the amount and dates read from it. **Save** stores them all; a file that cannot be saved stays in the list with the reason, and the others are saved.

### Fixes

- **Deleting a bill document deletes its file.** **Remove** on a bill or insurance document is now **Delete**, and it deletes the file from the bills or insurance folder as well, instead of leaving it behind on the shared drive. The confirmation says so. A file that another document still uses is kept, and if the file cannot be deleted (for example, it is open in another program), the message says where it stays.
- **Dropping a file on Upload bill file works.** "Or drop a file here" did nothing in the app, because the desktop window takes file drops before the page sees them. Dropped files are now added, and their text is read like chosen files.
- **Deleted or archived payees no longer show up in open pages.** Archiving, deleting, adding or renaming a payee in **Manage Entities** now updates the payee lists on pages that are already open, such as **Receipts**, **Statements**, **Insurance** and the new-files notice on **Bills**. Before, they kept offering the old list until the page was reopened. A receipt whose own payee was archived shows it as "(archived)", and a payee deleted while a receipt was open is cleared, so **Save Receipt** never fails on it.

## [0.28.0] - 2026-12-19

### What's new

- **Receipts page.** **Business** has a new **Receipts** page. Click **Add Receipts…** to add receipt PDFs or phone photos (JPG or PNG). Each one is read (photos and scans need OCR, set up in Settings), its merchant, date and total are filled in, and the file is copied into your book folder under `receipts/<business>/<year>/` with an `index.csv` list. Filter by business (or Personal), year and whether it is linked, and search the receipt text. Open a receipt to fix its details, add the business purpose in **Notes**, open the file, or delete it (the file stays in the folder).
- **Link each receipt to its transaction.** A receipt suggests transactions with the same total within a week, the same payee first; click **Link**. A linked receipt shows the transaction and **Open in Register**.
- **Missing Receipts.** The **Missing Receipts** tab lists a business's expenses for a year that have no receipt, with the total. Tick **Only $75 and over** to see what the IRS generally expects a receipt for, and click **Attach Receipt…** on a row to store the receipt already linked to it.
- **Ask records a bill payment.** Attach a payment confirmation in **Ask** and say "Record this bill payment". The card shows the payee, the bill month and whether it links a transaction already in your books or adds a new payment. Nothing is saved until you click **Confirm**.
- **Ask records a receipt split by category.** Attach a receipt and say "Record this receipt". Ask groups the items by category (tax and tips included, so they add up to the total), then splits the matching imported transaction or adds a new one. Receipts saved on the Receipts page can be recorded the same way, and they are linked to the transaction when you confirm.
- **Ask donates an invoice.** For example "Donate INV-2026-031 personally and link my software license as an out-of-pocket cost". Ask asks who gives it if you don't say, and the donation and its costs are saved together when you click **Confirm**.
- **Proposals is one table.** Every proposal is a row with its status, number of changes and dates. Filter by status, sort by any column, and click a row to review it underneath.
- **Delete old proposals.** Tick proposals and click **Delete Selected**, or **Delete** on the open one. Changes already applied stay in your books; a deleted committed proposal can no longer be undone.

### Upgrade note

- **This version upgrades your book** (it adds the receipts list). Once it has opened a shared book, the other computers need this version too before they can edit it.

## [0.27.0] - 2026-12-19

### What's new

- **Outlook works on every computer that opens the book.** The application (client) ID, each business's connected account and its sign-in are now saved in the book, so a second computer sends without connecting again. Anyone who can open or copy the book file can send as that account until you click **Disconnect** on the **Email** tab. The first time this version opens your book, the account already connected on that computer is copied into it.
- **Invoices show the late fee.** An open invoice with a late fee rule now says what will be added after the due date, for example "1.5% of the unpaid balance ($15.00 now) is added if unpaid on 2031-05-10 (30 days after the due date)". It is printed on the invoice PDF and shown under **Amount due** on the invoice.
- **Bills Grid is under Bills & insurance.** The sidebar's **Bills & insurance** group now lists **Bills Grid** next to **Insurance**; it is no longer under Books.
- **See only the bills you still have to pay.** Bills Grid now has status buttons like the Invoices page: **Due**, **Overdue**, **Partly paid** and **Paid**. At first the first three are on, so only payees with a bill still to pay are listed, and the page says how many payees are hidden. Turn them all off, or click **Show every payee**, to see everyone; fin-app remembers your choice.
- **Record a payment from the bill.** No transaction to link, for example a bill paid by check or not imported yet? **Record payment** in the bill window adds the payment (date, amount, the account it was paid from) to your books and links it to the bill in one step. The amount starts at what is still owed.

### Fixes

- **A bill paid with a credit card is filed under the vendor.** When a statement line reads like "Payment to Riverbend Water paid with Visa card", the import now suggests the vendor as the payee instead of the card issuer, so the payment shows on Bills Grid. If the vendor is not a payee yet, the suggested new payee is named after the vendor only.
- **A bill opens in a window.** Clicking a month's status (such as "Due $84.20 · 2 docs") or **Bill** now opens the bill in a window over the grid instead of at the bottom of the page, with **Linked payments**, **Find payment** and **Link manually** first. The status is underlined so it reads as something you can click.
- **The Upload bill file window fits without scrolling sideways.** Long payee names, file names and text read from the file now wrap or shorten, and Month and Year sit side by side.

### Upgrade note

- **This version upgrades your book.** Once it has opened a shared book, the other computers need this version too before they can edit it.

## [0.26.0] - 2026-12-19

### What's new

- **Donate an invoice to a nonprofit.** On an issued invoice, **More actions** has **Donate**, next to **Write off**. Choose how much to donate (the whole balance or part of it) and who gives it: **Me personally** or **A business**. The amount you donate comes off the balance as a "donation" credit note, and the hours and amounts stay on the invoice. A donation can be voided like any credit note. Nothing is added to your ledger, because no money moved.
- **The nonprofit's copy says no payment is due.** The invoice PDF and Excel file show a **Donated** line, and "Donated services: no payment due" when nothing is left to pay.
- **Out-of-pocket costs.** Each donation has **Out-of-pocket costs**, where you link the expense transactions you paid for that work, or unlink them.
- **In-kind giving report.** **Business Reports** has a new **In-kind giving** tab: for each nonprofit, the donations, hours, donated value, personal and business giving, and linked out-of-pocket costs, with CSV and Excel export.
- **Kept out of your tax figures.** The value of donated time is not a tax deduction (IRS Publication 526), so it never reaches a tax line or the TXF export. On accrual basis, a donation lowers gross receipts the same way a credit note does; cash-basis figures don't change.

### Upgrade note

- **This version upgrades your book.** Once it has opened a shared book, the other computers need this version too before they can edit it.

## [0.25.0] - 2026-12-18

### What's new

- **Keep your bills in fin-app.** On **Bills**, click **Upload bill file**, pick the payee, the month and whether it is a statement or a payment confirmation. fin-app reads the amount due, due date and statement date (or the amount and date paid) and shows them for you to check before saving.
- **Your files are stored next to your book under consistent names.** A statement for March 2026 becomes `bills/<payee>/2026/03-2026-statement.pdf` in the folder that holds your book, so it is on your shared drive too. Your original files are never renamed, moved or changed.
- **Each month shows due and paid.** Bills grid cells show the amount due and whether the bill is Due, Paid, Partly paid or Overdue. Click the status in a cell, or **Bill** in the panel of a selected cell, to see its files (**Open**, **Show in folder**), its fields and the payments linked to it.
- **Link bills to the payments that paid them.** **Find payment** suggests the transaction that most likely paid a bill, the same way invoices are matched to deposits. **Accept** links it and marks the bill paid; **Reject** hides that suggestion for good. **Match all** lists suggestions for every unpaid bill of the year, and **Link manually** covers card and loan bills paid by a transfer.
- **Bring in years of bills at once.** **Import from folder** reads a folder laid out as `<payee>/<year>/MM-YYYY-statement` (or `-payment`), copies what it recognises under the standard names and lists every file it could not place, so you can assign it or leave it out.
- **Files added to the shared folder are noticed.** When you open Bills, or click **Check for new files**, fin-app lists files in the `bills` and `insurance` folders that it does not know yet and offers to add them.
- **An index of your files on the drive.** fin-app keeps `index.csv` in the `bills` and `insurance` folders up to date, so you can find a file without the app.
- **Insurance policies.** The new **Insurance** page keeps your policy packages (declarations, policy booklet, endorsements) per insurer, policy and term. fin-app reads the text of every page, you can search a policy, and premium bills can be linked to their policy.
- **Ask about your bills and policies.** On **Ask**, questions like "Which bills are unpaid?" or "What is my deductible for water damage?" are answered from your bills and policy text, with the file and page quoted. On the Bills and Insurance pages, a file whose pages could not be read says so ("Text not read" or "3 pages not read").
- **Bills due on the dashboard.** A new **Bills due** card lists overdue bills and bills due in the next 14 days.

## [0.24.0] - 2026-12-18

### What's new

- **One Import page for every file.** Click **Choose file** on **Import** and pick a bank statement (PDF, OFX, QFX or CSV), an Excel bills workbook, QuickBooks exports or a GnuCash book. fin-app works out what the file is and shows it, such as "Bank statement · PDF". If it guessed wrong, click **Not right?** and choose the right kind.
- **The right importer runs on the same page**, under one step bar: Choose file, Check, Review, Done. Nothing is saved until you confirm, as before. Your statement import history and Undo are at the bottom of the page.
- **Statements, GnuCash and QuickBooks are no longer in the sidebar.** Everything they did is on Import, and old links to those pages open Import.
- **GnuCash setup moved to Settings.** **Link book** and **Account mapping** are on the new **GnuCash** tab in Settings. A GnuCash book picked on Import offers **Full import** or **Import a date range**.
- **fin-app asks before you switch GnuCash books.** Picking a different book from the one already linked asks first, because your saved mappings and earlier imports belong to the linked book.
- **Several QuickBooks exports can be picked together.** Other files are imported one at a time. Invoice imports stay on the Invoices page.

## [0.23.0] - 2026-12-18

### What's new

- **Search every transaction.** A new **Search** page in the Books group looks through all accounts and categories by payee, memo, split memo, check number, account or category name, or an amount such as 42.50. Narrow it with From and To dates, Account or category, Amount from and Amount to, and Status. The newest matches come first.
- **Open a result where it lives.** Double-click a result, or press Enter or **Open in register**, and that account's register opens at the transaction, even when it is outside the register's dates.
- **Find in register.** Each register has a **Find in register** box that narrows the lines of that account and says how many it shows. Running balances and totals stay the same.
- **Ctrl+F (Cmd+F on a Mac)** opens Search, or goes to the register's find box inside a register tab.

## [0.22.0] - 2026-12-17

### What's new

- **Send invoices from Outlook.** Invoices, estimates, reminders and customer statements open a review window: **To** (one or more addresses, starting with the customer's billing emails), **Cc**, subject, message and the PDF. With an Outlook account connected, **Send** sends it with the PDF attached, and the invoice is marked sent only after Microsoft accepted the email. Without one, **Open in mail program** works as before.
- **Connect Outlook in Business settings, Email tab.** Enter the application (client) ID once on each computer, click **Connect Outlook…** and sign in in your browser. **Send test email** sends a short message to your own address. The sign-in stays in the computer's password store, never in the book.
- **Send reminder** is a button on an overdue invoice. **Receivables** and **Customers** still send reminders too, and Customers has **Email statement**.
- **One dialog to add and edit a transaction.** **Quick add (N)** and **Edit** on **Payments** open the same dialog as **Manage Entities**, and the register has **Edit in dialog**.
- **Business tax exports list what makes up Other deductions.** The CSV, Excel and PDF exports end with a statement of that line, and meals on a form without a meals line are named in a note.
- **Choose a category's parent again** in **Manage Entities**. A new subcategory starts with its parent's purpose.

### Fixes

- Open pages stay in step: a change in the register, on Payments or elsewhere reloads the other open pages, and saving a transaction that changed somewhere else is refused with **Reload**, so one page can no longer undo another page's change.
- Changing a category's purpose no longer drops its tax line. A Schedule C line moves to the same line of the business's own form, or to **Other deductions** when that form has no such line, and the form names any line that saving would remove.
- Moving a category says first when the purpose or tax line it takes from its parent changes.
- The personal TXF export no longer includes categories of a business that files its own return, such as a partnership on Form 1065.
- **Add tax categories** is readable again: each box sits next to its line.
- An email is never marked sent when Microsoft did not accept it. If the result is unknown, fin-app says to check **Sent Items** and never sends again by itself.

### Upgrade note

- This version does not upgrade your book.
- To send with Outlook, the organization registers fin-app once with Microsoft and enters its application (client) ID on each computer. An administrator may need to approve fin-app once.

## [0.21.0] - 2026-12-17

### What's new

- **Manage Entities shows details beside the list.** Select a payee, account or category and its transactions appear next to it, without scrolling to the top of the page. The list and the details scroll on their own, and the arrow keys move through the list. Double-click an entry to edit it.
- **Categories are grouped by purpose.** Once you have a business, you see one group for each business, then **Personal**, then **Needs review** for categories you have not sorted, such as imported ones. One form sets the name, purpose and tax line.
- **Add tax categories from a list.** **Add tax categories…** shows the expense lines of a business's tax form. Tick the ones you need, and each becomes a category on that line.
- **Move transactions to another category together.** Tick them on **Payments**, in an account's register (click **Select** first) or in **Manage Entities**, then use **Move to category…**. You see the count, total, years and what is skipped before you confirm, and **Undo** reverses the whole move.
- **Merge categories.** **Merge into…** moves everything to another category and closes the old one. Later GnuCash, QuickBooks and workbook imports use the category you kept.
- **Edit a transaction in a dialog.** Double-click a transaction in **Manage Entities**. Split payments can be edited there too.

### Improvements

- **Set purpose…** sorts several categories at once, with **Undo**.
- **Filters** and the other buttons above the lists share one look.
- Merging payees moved from a card to **More actions** on the payee.
- Even rows in tables now show when you point at them.

### Upgrade note

- **This version upgrades your book.** Other computers sharing the book need this version before they can edit it.
- Your figures do not change until you sort, move or merge something. Once you do, past years can change too.
- The category form in **Manage Entities** no longer has a parent. To put a category inside another one, add it on the **Accounts** page.

## [0.20.0] - 2026-12-16

### What's new

- **You choose which expense categories count as business.** This works for every expense category except **Uncategorized**. Choose **Automatic**, **Always** followed by a business name, or **Never business**. Set it in **Business settings** under **Categories** (search, change several at once, and see suggestions for names with "business"), in an account's details, in the Expenses report, and in **Manage Entities** under **Categories** (edit a category; the new **Business use** column shows the setting). Subcategories follow their parent unless they have their own setting. A split payment counts line by line. The Expenses report shows why each payment counts.
- **A Help page in the sidebar.** It is searchable, works offline and covers every import. **Help** buttons on the import screens open the topic without losing your import. An empty book shows how to start.
- **Ask is redesigned.** It has example questions, chats grouped by date with search and rename, one box for your question and files, and clear setup steps. Ask answers how-to questions from the same help and links to the topic. Topics open without a model.

### Improvements

- Tables in answers show as tables.
- The **Business…** dialog explains what **Automatic** does.

### Upgrade note

- **This version upgrades your book.** Other computers sharing the book need this version before they can edit it.
- Your figures do not change until you set a category. Once you do, past years change too.
- A choice you made on a single transaction still wins.

## [0.19.0] - 2026-12-16

### What's new

- **Check numbers have their own column.** Bank and savings registers show an editable, sortable **Check #**. Statement, GnuCash and QuickBooks imports fill it when the file has check numbers, and it appears in search, exports, Ask and Reconcile.
- **Business Reports shows Profit & loss and Expenses,** each with graphs and CSV, Excel and PDF export.
- **You choose what counts as a business's expenses.** A business's accounts decide it, and **Business…** on a transaction adds it to or removes it from a business.
- **Legal structure and tax treatment.** Choose them for each business in **Business settings**, under **Tax & accounts**. The new **Tax** tab in Business Reports then shows the year by the lines of its tax form, with the same profit as Profit & loss.
- **Close and Reopen account** from Accounts and from an account's details. Closed accounts are left out of lists unless you show them. Accounts you archived before are now called closed.
- **Settings and Business settings are tabs** that keep your unsaved edits when you move from tab to tab.

### Improvements

- Accounts open at the current month onward, with **Show all dates** one click away.
- **Go to Settings** in the update message now opens Updates every time.
- The app asks before you lose unsaved edits by changing the register's dates or by switching to another business in Business settings.
- CSV statements can use a **Check number column**. In any statement for a checking or savings account, a payment described as "CHECK 1042" also fills in the number.

### Fixes

- PDF reports no longer stop after one page. Long reports continue on further pages.
- An account left open overnight no longer looks as if it has unsaved changes.

### Upgrade note

- **This version upgrades your book.** Once it has opened a shared book, the other computers need this version too before they can edit it.
- Check numbers that earlier imports put in the memo move to the new **Check #** column. The rest of the memo stays.
- Each business starts with its deposit accounts as its business accounts, except accounts that two businesses share. Review them in **Business settings**, under **Tax & accounts**, because all spending from them counts as business expenses.
- An invoice payment that is not linked to its bank deposit can be counted twice as income. Link it on the **Deposits & Matching** page.
- If your QuickBooks data uses accounts receivable or accounts payable, Profit & loss, Expenses and Tax may show too few expenses. To count a missing bill, select it in the accounts payable register and choose the business with **Business…**.
- Tax files (TXF) exported with **Detail** no longer include check numbers that moved out of the memo.
- The Tax tab helps you prepare a return. It is not a tax return or tax advice. For 2026, Forms 1120 and 1120-S use the 2025 line numbers, so check them against the 2026 forms.

## [0.18.0] - 2026-12-15

### What's new

- **Payees are matched on import.** Statement and spreadsheet imports look for the payee you already have. A clear match is filled in and marked **Matched**, others are suggested, and the statement's own text stays visible. When you choose a payee yourself, the app remembers it for the next import.
- **One searchable list for categories, payees and transfers.** It opens when you enter the field, finds any part of a name or path, and groups accounts by type, income included. The Register shows full account names with their parent below.
- **Every statement line shows Money in or Money out,** and you can switch a wrong one before importing.
- **Ask can read files.** Attach PDF, Excel, CSV, OFX, QFX, text or image files to a question. They are read on your computer, and only their names are saved with the chat. An answer that quotes a file is saved like any other answer.
- **Ask can clarify a question.** Choose a small **Clarify model** in Settings and it tidies up unclear questions, or asks you which meaning you intended. It is off until you choose one.

### Improvements

- Choosing another account for an import keeps the payees, categories, skipped lines and directions you set.
- **Apply to similar** copies a payee or category to other lines with the same statement name.
- Success messages now appear in a corner and go away by themselves. Most errors stay until you close them.
- Ask tries again when the model returns nothing, and offers **Try again** instead of ending without an answer.
- Merging two payees also remembers the old name for later imports.

### Fixes

- Cash withdrawals and other money-out lines in PDF statements that print amounts without a minus sign were imported as deposits. The app now follows the statement's section headings.
- A checking statement that mentions a credit card is no longer read as a card statement, which reversed its amounts.
- Reading a spreadsheet again no longer adds old rows twice without asking when you had changed their payee by hand.

### Upgrade note

- **This version upgrades your book.** Once it has opened a shared book, the other computers need this version too before they can edit it.
- If an earlier import recorded withdrawals as deposits, undo that import on the Statements page and import the file again. If you already reconciled that account, check it before you undo.

## [0.17.1] - 2026-12-15

### Improvements

- The buttons on the Reconcile screen now stand out and stay in view while you scroll. **Finish** is the main button, and while you reconcile, the bar says why if you can't finish yet.
- The toolbar buttons on the Register, Reports, Accounts and Entities pages look like every other button in the app, with a border and an icon. Each toolbar's main action is highlighted and Delete is red.
- **Back** and **Save and close** on the Reconcile screen did the same thing. You now see only the one that applies.
- Buttons are more consistent on other screens: "Back to…" buttons have a border and an arrow, and buttons repeated on every row no longer compete with the page's main button.
- The app now says why **Merge payees** or **Link payment** is unavailable, as it already did for QuickBooks import.

### Fixes

- **Save and close** now saves a statement date or ending balance you changed but had not applied with **Update**. Before, those changes were lost.
- Red buttons stay red when you point at them.
- Closing a Reconcile tab with unapplied changes now asks before discarding them.

### Upgrade note

- There is no schema change in this version. Your existing data is unchanged.

## [0.17.0] - 2026-12-15

### What's new

- Importing a statement is now one screen. Transactions show as soon as a file is read (for a CSV file with no saved column mapping, once you map its columns). Choose an account and you can pick categories and import right there. There is no separate Review step.
- Page text that isn't a transaction is folded away. Only lines that might be missed transactions are flagged for you to look at.

### Improvements

- Notes under the transactions table no longer make a good PDF read look failed.
- The AI model is no longer started when the text in the PDF was read and the balances add up. When it does run, it runs with thinking off, so it answers faster.
- The category picker now fits in narrow windows.
- An account suggested late never replaces the account you already picked.
- A saved CSV column mapping is applied by itself only when it fits the file, and the mapping folds away once it is applied. When a PDF's balances don't match, the overview says what the transactions add up to and what to do.

### Upgrade note

- There is no schema change in this version. Your existing data is unchanged.

## [0.16.0] - 2026-12-14

### What's new

#### Account details

- A new **Account details** dialog keeps each account's bank details in one place. Open it from the Accounts page or from an account's register (**Account details** at the top). The Entities page opens the edit form, not the details view.
- The fields depend on the account type:
  - Bank and savings accounts: bank name, account holder, routing number, wire routing number, SWIFT code, account number, phone, website, address and notes.
  - Credit card and loan accounts: the same, without the routing, wire routing and SWIFT numbers. The bank name is called **Lender**.
  - Cash accounts and placeholder accounts have no bank details.
  - If an account has no subtype, choose one first to add bank details.
- Account numbers are hidden except for the last four digits. Use **Show** to see the whole number. **Copy** buttons copy the routing number, wire routing number, SWIFT code or account number. You can copy the account number while it is hidden.
- The numbers are stored unencrypted in your book and in its backups. Keep your book and backups somewhere only you can reach.
- If you imported an OFX or QFX statement for the account, fin-app can suggest its account number and, for bank and savings accounts, its routing number. Nothing is saved until you choose **Use these numbers** and then save.
- fin-app checks routing numbers for typos and won't save one that isn't valid.
- Bank details are never sent to the AI assistant.

### Improvements

- The Entities page now asks for a parent account and a subtype when you add or edit an account, instead of a Kind, and its accounts list shows the subtype instead of a Kind. Because of this, an existing account can no longer be switched between asset and liability on that page.
- When you rename an account, open register tabs, the Accounts page and the Entities page show the new name right away. A transaction you are still typing keeps its account.
- On a read-only book, adding, editing and archiving accounts and setting an opening balance are turned off, with the reason shown when you point at the button.

### Upgrade note

- This version upgrades a book to schema version 23, which adds the account details table. Your existing data is unchanged.
- A book opened by 0.16.0 opens read-only in 0.14.1, 0.14.2 and 0.15.0, which then ask you to install the update. Update every computer that shares a book.

## [0.15.0] - 2026-12-14

### What's new

- PDF statement import is rebuilt. Choosing a PDF starts one automatic read: fin-app reads the text layer first, then uses your local vision model if the text doesn't add up, and uses OCR for a scanned PDF when no vision model is ready, downloading the OCR models first (about 12 MB) if they aren't installed. If that download fails, **Check again** tries again. **Read again** runs the read again. The **Try OCR**, **Learn layout with AI** and **Try vision model** buttons are gone.
- A statement that was read now always opens in Review, even when some checks fail. If the balances don't add up or a balance is missing, tick **I checked these lines against my statement** before importing.
- When no suitable AI model is ready, the PDF panel says what's missing (Ollama isn't running, no model is installed, no Statements model is chosen, or the model can't read images) and shows the next step, including an `ollama pull` command to copy.
- A **Lines per page** summary shows how many lines were read on each page and anything that wasn't read.
- If the PDF reader is missing, the PDF panel now says so and what to do, instead of showing an error. **Check again** opens the PDF again.

### Improvements

- For developers: `npm install` and `npm run tauri dev` now download the PDF reader (PDFium) automatically.

### Fixes

- Some PDF statements could never reach Review because parts of the statement were read as a bank statement and other parts as a card statement. fin-app now goes with the label most of the statement has.
- If the PDF reader couldn't be loaded, PDFs kept failing to open until fin-app was restarted. fin-app now tries again each time you open a PDF.

## [0.14.2] - 2026-12-14

### Fixes

- The question box on the Ask page keeps its full width. At some window widths it could shrink to about one character.
- The dashboard's Accounts receivable card now counts active businesses only, so archived businesses no longer add to its totals, and it is hidden when no business is active.
- On a read-only book, Settings now turns off **Back up now**, **Restore** and **Move book to shared location**, which can't work there, and says why.
- If your only business is archived, Settings now says you can unarchive it, instead of only offering to add a new one.
- Settings gives clearer messages when you move a book to a shared folder: it says you need to restart fin-app, and it no longer shows the old folder's backups as if they were the shared book's.

## [0.14.1] - 2026-12-13

### What's new

- If a newer version of fin-app has upgraded your book, this version now opens it read-only and tells you to install the update in Settings. Your book is not changed. Versions before 0.14.1 do not protect books kept on this computer (books in a shared folder were already protected).

### Improvements

- Business is now a built-in module of fin-app. It works exactly as before.

## [0.14.0] - 2026-12-13

### What's new

#### Import from QuickBooks

- A new **QuickBooks** page under Data reads exports from QuickBooks Online and QuickBooks Desktop: IIF lists and transactions, the Account List or Account Listing report, and the Journal report (`.iif`, `.csv` or `.xlsx`).
- You choose **Full history** or **Accounts + opening balances**, then review the import:
  - account types, which you can change;
  - matches with accounts already in your book;
  - possible duplicates;
  - any line that won't import, with its reason.
- fin-app backs up your book, then imports everything in one step. Importing the same files again adds nothing twice.
- Customers and vendors become payees. QuickBooks company files (`.QBW`) can't be read, so export the reports instead.
- New guide: [Switching from QuickBooks](https://kdcllc.github.io/fin-app/switch-from-quickbooks.html).

#### Combined deposits

- One deposit can now pay several invoices, even for different customers.
- A deposit a few percent short of its invoices, such as one with a card or bank fee taken out, is still suggested. When you confirm it, the shortfall is written off as a "Processing fee" credit note.
- You can start linking a deposit from Deposits & Matching, from the register's **Apply to invoices**, or from an invoice's **Link a deposit**. The dialog has a customer filter and a **Fill oldest first** button.

### Upgrade note

- This version upgrades a book to schema version 22, which adds the QuickBooks import tables.

## [0.13.0] - 2026-12-12

### What's new

- **Business settings** now has its own page in the Business group of the sidebar, with your profile, logo, numbering, templates and late fees. **Settings** shows a card that opens it, or **Set up your business** if you don't have one yet.
- Invoice numbers can follow your customers. You can give each customer a code to use in the number, and choose one counter for the whole business or one per customer. When you issue an invoice you can type the number yourself, and the field previews the next one.
- You can delete an unpaid invoice from the list or from the invoice itself, after typing its number. Paid invoices, credited invoices and recurring sources are protected, and numbers are never reused.
- The **Ask** assistant can do your invoicing. Say something like "invoice Acme for Dec 1 to 15, 32 hours of API work" and it asks for anything missing, then shows a **Confirm** / **Cancel** card. Nothing is written until you click **Confirm**. The same works for issuing, marking sent, recording payments, voiding, credit notes, write-offs, estimates, time logging, recurring schedules and reminders.

### Improvements

- Invoices have a new look:
  - the PDF has a classic letterhead with a DRAFT, PAID or VOID stamp;
  - the invoice view shows the **Amount due** up front with one main action;
  - the **Invoices** list has summary totals, status chips, search and an **Actions** menu on each row.
- Bank statement files that fin-app archives next to your book are now named `<Account> YYYY-MM`. Older archived files are renamed in the background when you open the book.

### Upgrade note

- This version upgrades a book to schema version 21, which adds per-customer invoice numbering and the assistant's invoicing actions.

## [0.12.0] - 2026-12-11

### What's new

- **Estimates**: create quotes, email them, mark them accepted or declined, and turn them into invoice drafts. Estimates expire after a set number of days, and PDF and Excel copies are archived like invoices.
- Recurring invoices on a weekly, every-two-weeks or monthly schedule. Drafts for any missed dates are created when you open **Invoices**. They are never issued automatically.
- **Time Log**: log hours per customer, then turn unbilled time into an invoice draft, either a new one or one you already have.
- Collections: **Send** and **Remind** open emails in your mail app, using templates you set for each business. The overdue list shows when you last reminded each customer, and **Remind all** sends one email per customer. Late fees, a percent or a flat amount after a number of days, are suggested and created as separate fee invoices.
- **Business Reports** has four tabs: revenue by month or customer, 1099 reconciliation, year-end income, and an export in your tracker's layout. You can also make customer statement PDFs, which are archived.
- You can import invoices from earlier this year from their Excel files. Anything that can't be read is listed, duplicates are left out, and each file is attached to the invoice it created.

### Improvements

- **Deposits & Matching** has a date filter, and deposits you link by hand are now recorded as manual links.

### Fixes

- The tracker import reads dates stored as text and finds totals rows more reliably.
- Credit notes now mirror the invoice they credit, invoice numbering never goes back to an earlier year, and negative quantities show correctly.
- Confirmation messages appear only after the refreshed data has loaded, and a slow earlier report can no longer replace a newer one.

### Upgrade note

- This version upgrades a book to schema version 20, which adds the estimates, recurring schedules, time log, reminders and 1099 tables. Your existing data is unchanged.

## [0.11.0] - 2026-12-11

### What's new

- A new **Business** area for billing your customers. It appears in the sidebar once you have set up a business.
- In **Settings**, under Business, you can set up one or more businesses, each with a logo, an invoice-number pattern that can reset every year, payment terms, payment instructions, a tax rate, deposit accounts and custom fields printed on invoices.
- **Customers**: set each customer's rate, terms, billing emails and custom fields, and see their open and overdue balances.
- **Invoices**: add hourly, item and expense lines with tax and discount. You can issue, mark sent, void, credit, write off or duplicate an invoice, and enter past invoices with their own numbers.
- Each invoice is saved as a PDF and an Excel file in an `invoices` folder next to your book (next to the shared book if you use one). Existing files are never overwritten.
- **Deposits & Matching** links the bank deposits already in your books to the invoices they paid. It suggests matches, including one deposit that covers several invoices, and lets you link by hand, link part of a deposit, or ignore deposits that aren't invoice payments.
- **Receivables** shows aging buckets, overdue invoices and customer balances, and the **Dashboard** has an **Accounts receivable** card.
- A tracker import wizard brings in invoices you issued earlier this year from a tracker spreadsheet. Every cell is imported or listed as unreadable, it's safe to run again, and invoice numbering carries on afterwards.

### Upgrade note

- This version upgrades a book to schema version 19, which adds the Business tables.

## [0.10.0] - 2026-12-11

### What's new

- You can now change the category, payee and memo of a reconciled transaction. The amount, date and reconciled lines stay locked, so your reconciled balances don't change. Changes proposed by the **Ask** assistant follow the same rule.
- **Manage Entities** has a period control (This year, Year, Custom range, All time) and a **Show entities without activity** option.
- **Payments** opens on the current month and has a new toolbar with a month stepper, date range, search, filters and sort.

### Improvements

- Pages now use the full width of the window.
- The account picker in **Accounts** views is now a searchable list where you can pick several accounts.
- Your **Ask** conversation stays put when you move to another page and back.
- In AI settings you can choose one model for **Ask** and a different one for reading statements.

### Fixes

- The **Dashboard** no longer shows "Year 0" when the saved default year is invalid.
- **Payments** no longer shows results from an older search when a newer one finishes first.

## [0.9.2] - 2026-12-10

### Improvements

- fin-app has a new app icon, and the sidebar shows it beside the app name with a **Shared book** or **Local book** label.
- Updated libraries to clear security alerts, including the ones used to read and write Excel files.

## [0.9.1] - 2026-12-10

### Improvements

- In date fields, Tab now moves straight to the next field. Press Alt+Down to open the calendar.
- **Accounts** remembers your sort for each view.
- Account search in **Manage Entities** matches the account name and last four digits.
- After a statement import, the result shows at once while the source file is archived in the background.
- The **GnuCash** import checks that your From and To dates are in order when you click **Plan import**, instead of undoing what you typed.
- Updated the app framework and its plugins.

### Fixes

- On first launch the window opens centred on screen. Before, it could open off-centre and partly off-screen.
- The default window size is now 1200 × 800, so nothing is cut off.
- Rows in the **Register** stay on one line at any window width.
- When you close the app, keyboard focus stays in the closing dialog and comes back after **Cancel**.

## [0.9.0] - 2026-12-09

### What's new

- fin-app remembers the size and position of its window, and whether it was maximised. A window saved on a monitor you've since disconnected comes back on a visible one.
- **Manage Entities** has a search box on each tab, and shows the transactions of the payee, account or category you select, with a count and total.
- After a successful import, fin-app keeps a copy of the statement or spreadsheet in a `statements` folder next to your book (in the shared folder for a shared book). **Statements** history has **Show archived file**.

### Improvements

- Every date field works the same way: type `yyyy-mm-dd` or `m/d/yyyy`, or pick from a calendar that closes when you click or tab away.
- In **Accounts**, click a column header to sort. Sub-accounts stay under their parents.
- **Bills Grid** hides payees with no payments in the selected year. Tick **Show all payees** to see them again.
- Better accessibility across the app: clearer focus, labelled controls, announced errors, stronger borders, calmer charts if you prefer reduced motion, and a confirmation before you reject a proposal set or dismiss a suggestion.

### Fixes

- In the **Register**, the new-transaction row keeps every field inside its own column at any window width.
- Backups and shared-book saves work more reliably on network shares (SMB/CIFS), and a failed copy now names the file.

### Upgrade note

- This version upgrades a book to schema version 18, which records where each imported file is archived.

## [0.8.0] - 2026-12-09

### What's new

- A new look modelled on GnuCash. Accounts and registers open as tabs, so you can work in several accounts side by side, and reconciliations open in their own tabs.
- The **Register** is a GnuCash-style grid with a toolbar, a blank row for new entries (Enter saves, Esc cancels), inline editing, splits that open in place, and Present, Future, Cleared, Reconciled and Projected minimum balances at the bottom.
- **Accounts** is a tree table with a toolbar, keyboard navigation and a column chooser.
- Press Ctrl+K (Cmd+K on a Mac) to jump to any page or account. Ctrl+W closes a tab and Ctrl+Tab moves between tabs.
- Light and dark themes follow your system, or choose in **Settings** > **Appearance**, where you can also pick a compact layout.
- **Statements** imports PDF bank and card statements. Every line is checked against the statement's own totals before anything is written, and lines that can't be read are listed. A scanned or unusual statement can be retried with OCR or with your local AI model, and a layout it learns can be saved for next time.
- The **Ask** assistant can propose changes to categories, payees, memos, reconcile marks and tax lines. You review them on the new **Proposals** page, accept or reject each one, commit them in one step, and undo later.
- You can export tax-line totals as a TXF file for tax software, from the tax lines dialog.

### Improvements

- While a PDF is being read, **Statements** shows each step and the time taken, and you can cancel OCR. **Statements** and **Import** keep their work when you switch to another page.
- The **Register** is no longer in the sidebar. Open a register from **Accounts**, the Ctrl+K search or **Jump**.

### Upgrade note

- This version upgrades a book to schema version 17, which adds PDF statements, proposals and TXF codes.

## [0.7.0] - 2026-12-08

### What's new

- **Accounts** has views. Pick a built-in view (All accounts, Bank & cash, Credit cards, Loans, Income, Expenses) or save your own, with filters by type, name or hand-picked accounts, hide zero balances, show archived, sorting and subtotals. The page reopens on your last view.
- **Reports** has an **Account view** selector, so a view can limit reports and exports to its accounts and categories.
- A new **Ask** page: a private assistant that answers questions about your books using a model running in Ollama on your own computer. Nothing leaves your computer, and cloud models are refused.
- Answers cite the transactions they used. Any figure that can't be traced to your books is flagged or removed, and tax answers include a "not tax advice" note.
- You can tag accounts with tax lines (Schedule A, W-2 and so on). Sub-accounts inherit them, and the assistant uses them for tax questions.
- AI settings let you pick a local model, with suggestions based on your computer's hardware, and set the context size.

### Upgrade note

- This version upgrades a book to schema version 15, which adds saved account views, Ask conversations and tax lines.

## [0.6.0] - 2026-12-07

### What's new

- A new **Statements** page imports OFX, QFX and CSV files from your bank or card. You review every line before anything is written, and lines that can't be read are listed with the reason.
- Lines you've already imported show as **Already imported**, so you can safely import an overlapping month again.
- A line with the same amount within three days of a transaction you entered by hand is offered as **Link to existing**, instead of making a duplicate.
- Each new line suggests a category: the payee's default, then the last one used, then Uncategorized. You can change any of them before importing.
- For CSV files you map the columns once per account, and fin-app reuses that mapping.
- Every import is listed in a history, and you can undo one as long as none of its transactions are reconciled.
- **Reconcile** starts from the ending balance on your latest OFX statement, and has **Record empty statement** for a period with no activity.

### Upgrade note

- This version upgrades a book to schema version 13, which adds the statement import tables.

## [0.5.1] - 2026-12-07

### Fixes

- **Finish** on the **Reconcile** page is now all-or-nothing, and won't record a reconciliation with nothing in it.
- Cleared balances and transaction counts are now correct when a transaction has several lines in the same account.
- When you un-reconcile a transfer that another account still has locked, the message now says so, and no false success message appears.
- The reconcile button in the **Register** can't be clicked twice, and screen readers announce its state.
- Amounts show in dollars, counts read "1 transaction" or "N transactions", and the form clears after **Finish**.
- A missing transaction, nothing to reconcile, or trying to edit a reconciled transaction now shows a plain message instead of failing silently.

### Upgrade note

- This version upgrades a book to schema version 12, which records how many transactions each reconciliation covered.

## [0.5.0] - 2026-12-06

### What's new

- You can reconcile a bank, cash or credit-card account against a statement. Enter the statement date and ending balance, tick matching transactions until the difference is $0.00, then click **Finish**. Reconciled transactions are locked against edits.
- **Save and close** lets you pause a reconciliation and pick it up later, and past reconciliations are kept in a history.
- The **Register** has an R column. Click it to mark a transaction cleared, or to un-reconcile one after confirming. It also has a **Reconcile** button.
- **Accounts** shows the reconciled balance and last reconciled date for asset and liability accounts, such as bank, card and loan accounts, with a **Reconcile** button.

### Upgrade note

- This version upgrades a book to schema version 11, which adds reconciliations.

## [0.4.0] - 2026-12-06

### What's new

- You can keep your book in a folder on a network share and use it from several computers, one at a time. Choose **Open a shared book** on first run, or **Move book to shared location** in **Settings**. Your original local book is kept.
- A lock file stops two computers from editing at once. Another computer sees who has the book open and can open it read-only, or take over if the lock is stale.
- You work on a local copy, which is saved back on **Save to share**, every 5 minutes when something changed, and when you close. A safety copy is taken first.
- After a crash you choose whether to keep your local or the shared changes, and the other version is saved as a conflict copy. If the share can't be reached, you can retry or open read-only.
- The status bar shows Saved, Unsaved, Saving, Read-only, Lock lost or Share unreachable. If saving fails when you close, you can retry, quit anyway or cancel.
- Backups of a shared book are kept on the share, so any computer can restore them.

### Upgrade note

- If you share a book, update every computer to the same version. An older version opens a book saved by a newer one read-only.

## [0.3.0] - 2026-12-05

### What's new

- A new **Full import** tab on the **GnuCash** page brings in a whole GnuCash book, its account tree and every transaction, from the SQLite or XML format. Your GnuCash file is never changed.
- Before anything is written, you see a preview of what will be created, matched, linked or left out, with the reason. fin-app backs up your book, then imports everything in one step.
- Payments already in fin-app are linked rather than duplicated, and running the import again adds nothing.
- Items fin-app doesn't support yet, such as investments and foreign currency, are listed as not imported.

### Improvements

- After an import, **Account mapping** shows linked accounts as linked, and asks before you change or remove a link.
- The preview counts match what will be written, and **Back up and import** is turned off when there is nothing new to import.
- Closed (archived) accounts can be chosen as matches, so a closed card's history isn't imported twice. You're warned before creating an account that duplicates an existing one.

### Fixes

- The GnuCash **Import** tab now reads transaction dates from books saved by GnuCash 3.0 and later.

### Upgrade note

- This version upgrades a book to schema version 10, which records links between GnuCash transactions and ones already in fin-app.

## [0.2.0] - 2026-11-28

### What's new

- fin-app is a personal-finance desktop app that keeps your money in a double-entry book file on your own computer, with no cloud or server.
- **Import** reads your yearly bill-pay Excel workbook, with a review step before anything is saved.
- **Dashboard**, **Bills Grid** and **Payments** show the month at a glance, your bills by month for the year, and every payment you record. **Manage Entities** looks after payees, accounts and categories.
- **Accounts** shows your account tree with balances as of any date. You can add, edit and archive accounts, and set opening balances.
- **Register** shows one account's transactions with a running balance. You can enter transfers, income and transactions split across several accounts, and fin-app won't save one until it balances.
- **Reports** charts spending by category, payee ranking, spending trend, year-over-year and account usage, and exports them to PDF, Excel or CSV.
- **GnuCash** links a GnuCash SQLite book, maps its accounts to yours, and imports its transactions after a review. Your GnuCash file is only read.
- **Settings** makes timestamped backups on a schedule or on demand, restores them, and checks for app updates.

### Upgrade note

- If you used an earlier build, this version upgrades your book to schema version 9, the double-entry ledger, after taking a verified backup. Every payment and category carries over. The GnuCash export and reconcile-against-GnuCash tools from earlier builds are removed.
