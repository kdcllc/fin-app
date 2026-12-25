import type { HelpTopic } from "../types";

export const BOOKS_TOPICS: readonly HelpTopic[] = [
  {
    id: "register",
    title: "The register",
    section: "Books",
    summary: "See and edit the lines of one account.",
    keywords: ["register", "ledger", "transaction", "edit", "add", "split", "check", "delete"],
    body: [
      {
        kind: "text",
        text: "The register lists the transactions of one account, with a running balance. A transaction is one movement of money, such as a purchase or a deposit.",
      },
      {
        kind: "steps",
        items: [
          "Open **Accounts**, select an account and click **Open**. The register opens in its own tab.",
          "It shows the current month. Use **From date** and **To date**, or **Show all dates**, to see more. Balances still count earlier transactions.",
          "To add a transaction, fill in the blank row at the bottom and press Enter, or click **Add transaction**. Esc or **Cancel** discards it.",
          "To change one, double-click its row, or select it and click **Edit**. Then press Enter. **Delete** removes it after you confirm. **Edit in dialog** opens the same fields in a larger form. **Duplicate** copies it into the blank row.",
        ],
      },
      {
        kind: "text",
        text: "The two amount columns depend on the account. A bank account has **Deposit** and **Withdrawal**. A credit card has **Payment** and **Charge**. Bank and savings registers also have a **Check #** column.",
      },
      {
        kind: "text",
        text: "If a transaction changes on another page while you are editing it, saving is refused and says **This transaction was changed somewhere else.** Your typed text stays until you click **Reload**, which shows the stored version.",
      },
      { kind: "heading", text: "Split a transaction" },
      {
        kind: "text",
        text: "A split sends one payment to several categories, for example a shop bill that was partly food and partly household. Click **Split** and give each part its category and amount. The parts must add up to the total, or you cannot save.",
      },
      { kind: "heading", text: "The R column" },
      {
        kind: "text",
        text: "**R** shows the state of each line: n is not cleared, c is cleared (it appeared on a statement) and y is reconciled. Click n or c to switch between them. Click y to un-reconcile the line after you confirm. A reconciled line can still change its category, payee and memo, but not its date or amount.",
      },
      {
        kind: "text",
        text: "The footer shows **Present**, **Future**, **Cleared**, **Reconciled** and **Projected Minimum** totals. **Jump** opens the register of the other account in the transaction.",
      },
    ],
    related: ["reconcile", "accounts-and-categories", "import-fix"],
    page: { id: "accounts", label: "Accounts" },
  },
  {
    id: "search",
    title: "Search transactions",
    section: "Books",
    summary: "Find any transaction in your book and open it in its register.",
    keywords: ["search", "find", "look up", "payee", "memo", "amount", "check number", "filter"],
    body: [
      {
        kind: "text",
        text: "The **Search** page looks through every transaction in your book, in all accounts and categories. It finds payments, deposits, transfers and splits. The newest come first.",
      },
      {
        kind: "steps",
        items: [
          "Click **Search** in the sidebar, or press Ctrl+F (Cmd+F on a Mac) on any page that is not a register.",
          "Type in **Search transactions**. It matches the payee, memo, check number and account or category name. Every word you type must match somewhere. Capitals and accents do not matter. To find an amount, type only the amount, such as 42.50.",
          "Narrow the list with **From** and **To** dates, **Account or category**, **Amount from** and **Amount to**, and **Status**. **Clear** resets the text and every filter.",
          "To open a result, double-click its row, or select it and press Enter or click **Open in register**. The register of that account opens at the transaction.",
        ],
      },
      {
        kind: "list",
        items: [
          "Amount filters compare amounts without their sign, so 100 finds both a 100.00 payment and a 100.00 deposit.",
          "**Account or category** lists open accounts. Tick **Show closed** to pick a closed one too.",
          "**Status** finds lines that are not cleared, cleared or reconciled.",
          "Up to 500 of the newest matches are shown. When there are more, the page says so. Narrow your search to see the rest.",
        ],
      },
      { kind: "heading", text: "Find in a register" },
      {
        kind: "text",
        text: "In a register tab, Ctrl+F (Cmd+F on a Mac) goes to the register's own **Find in register** box instead. It filters the lines of that account only. **Clear** shows every line again.",
      },
    ],
    related: ["register", "reconcile", "accounts-and-categories"],
    page: { id: "search", label: "Search" },
  },
  {
    id: "reconcile",
    title: "Reconcile an account",
    section: "Books",
    summary: "Check an account against its statement.",
    keywords: ["reconcile", "match", "cleared", "statement", "balance", "difference", "check"],
    body: [
      {
        kind: "text",
        text: "To reconcile is to check your records against the statement from your bank. You tick each transaction that is on the statement. When the ticked ones add up to the statement's ending balance, the account agrees with the bank.",
      },
      {
        kind: "steps",
        items: [
          "Open **Accounts**, select a bank, cash or credit card account, and click **Reconcile**. After a statement import with a balance, a **Reconcile** button for that account also appears on **Statements**.",
          "Enter the **Statement date** and the **Ending balance** from the statement. Click **Start**.",
          "In **Transactions to clear**, tick each transaction that is on the statement. Only those dated on or before the statement date can be ticked. **Show transactions after the statement date** lists later ones.",
          "Watch **Starting**, **Cleared** and **Difference**. The goal is a **Difference** of 0.00 and the word **Balanced**.",
          "Click **Finish**. The ticked transactions are marked reconciled and the reconciliation is added to **History**.",
        ],
      },
      {
        kind: "list",
        items: [
          "**Finish** stays unavailable until the difference is 0.00. The page says why.",
          "**Save and close** keeps your work to continue later. **Back** leaves when nothing is in progress.",
          "**Record empty statement** records a statement period that has no transactions, when the difference is 0.00.",
          "There are no adjustment entries. If the numbers do not agree, look for a missing or extra transaction.",
        ],
      },
      {
        kind: "note",
        text: "A closed account must be reopened before you can reconcile it.",
      },
    ],
    related: ["register", "import-statement"],
    page: { id: "accounts", label: "Accounts" },
  },
  {
    id: "bills",
    title: "Bills and payments",
    section: "Books",
    summary: "Track bills by month and what you paid.",
    keywords: ["bill", "payment", "due", "grid", "month", "payee", "paid", "record"],
    body: [
      {
        kind: "text",
        text: "Two pages help you follow bills. **Bills Grid** shows a year at a glance. **Payments** is a list for adding and finding payments.",
      },
      { kind: "heading", text: "Bills Grid" },
      {
        kind: "text",
        text: "Each row is a payee and each column is a month, with totals. Use **Previous year**, **Next year** or **Year** to move. The status buttons above the grid (**Due**, **Overdue**, **Partly paid**, **Paid**) filter it like the status filter on Invoices: at first Due, Overdue and Partly paid are on, so only payees with a bill still to pay are listed. Turn them all off, or click **Show every payee**, to see every payee; payees with no payments that year are then hidden, unless they have a bill that year, and **Show all payees** shows them all. A cell with a bill also shows its amount due and whether it is Due, Paid, Partly paid or Overdue; click that status, or **Bill** in the panel of a selected cell, to open the bill in a window with its files and linked payments, **Find payment**, **Link manually** and **Record payment**. Bill files and insurance policies are explained in **Bill files and insurance**.",
      },
      {
        kind: "steps",
        items: [
          "Click a cell. A panel lists the payments in that payee and month.",
          "To add one, fill in the **Add payment** form with a date, an amount and an optional memo, then click **Add payment**.",
          "Use the buttons on a payment to edit or delete it. Deleting asks you to confirm and cannot be undone.",
        ],
      },
      { kind: "heading", text: "Payments" },
      {
        kind: "text",
        text: "The **Payments** page opens on the current month. Click **Quick add (N)**, enter the payee, account, category, date and amount, then click **Save payment**. Choosing a payee fills in its usual account and category. **Edit** opens the same form for a payment. Filter by account, category and amount to find one. A reconciled payment can change only its category, payee and memo, and cannot be deleted until you un-reconcile it in the register.",
      },
    ],
    related: ["register", "reports"],
    page: { id: "bills", label: "Bills Grid" },
  },
  {
    id: "reports",
    title: "Reports",
    section: "Books",
    summary: "Totals by category, payee and month.",
    keywords: ["report", "total", "chart", "pdf", "spending", "export", "trend", "excel"],
    body: [
      {
        kind: "text",
        text: "The **Reports** page turns your payments into totals and charts. Choose what to see, then read the chart and the **Results** table.",
      },
      {
        kind: "steps",
        items: [
          "Open **Reports** and pick a **Report type**: **Where the money goes**, **Payee ranking**, **Spend trend**, **Year-over-year** or **Account usage**.",
          "Choose the time with **Window preset**: **Calendar year**, **Trailing 12 months**, **All time** or **Custom from/to**.",
          "Narrow it with **Account view**, **Account filter** or **Category filter**. Payments with no category are under **Uncategorized**.",
          "Read **Total spend**, the chart and the table.",
        ],
      },
      {
        kind: "text",
        text: "The buttons at the top save what you see: **Export PDF** for the report, **Report table (.xlsx)** or **Report table (.csv)** for the table. There are also **Raw payments** and **Year sheet** buttons. The year sheet ignores the account and category filters.",
      },
      {
        kind: "note",
        text: "For a business, **Business Reports** has Profit & loss, Expenses and Tax. See Business tax.",
      },
    ],
    related: ["business-tax", "ask", "accounts-and-categories"],
    page: { id: "reports", label: "Reports" },
  },
  {
    id: "backup-shared",
    title: "Backups and shared books",
    section: "Books",
    summary: "Keep your book safe and share it between computers.",
    keywords: ["backup", "restore", "shared", "sync", "network", "copy", "lock", "computers"],
    body: [
      { kind: "heading", text: "Backups" },
      {
        kind: "text",
        text: "A backup is a dated copy of your whole book. Open **Settings** and the **Backups** tab.",
      },
      {
        kind: "list",
        items: [
          "**Enable automatic backups** is on at first. A new backup is made after the **Backup interval (days)**, 7 at first. The oldest are removed beyond **Retention (max backups)**, 20 at first.",
          "**Back up now** makes one at once. Do it before a big import.",
          "**Available backups** lists them. Click **Restore** beside one and confirm with **Confirm restore**. The current book is replaced, after a safety backup of it is made. Anything entered since that backup is lost.",
        ],
      },
      {
        kind: "text",
        text: "The **Full import** on the GnuCash page, the QuickBooks import and the update of your book to a newer version also make a backup first. Keep copies on another drive too, because a backup next to the book does not help if the drive fails.",
      },
      { kind: "heading", text: "A shared book" },
      {
        kind: "text",
        text: "A shared book lives in a network folder so you can use it from several computers, one at a time. Choose **Open a shared book…** on the first screen, or open **Settings**, the **Shared book** tab and click **Move book to shared location…**.",
      },
      {
        kind: "list",
        items: [
          "Only one computer can make changes. The others see **The shared book is in use** and can **Open read-only**, or **Take over** when fin-app on the other computer has been closed or cut off from the folder for 10 minutes. While fin-app is open there, even if nobody uses it, you have to wait until it is closed. Taking over can lose its unsaved work.",
          "Your changes are saved to the shared folder every 5 minutes, when you close and when you use **Save to share** at the bottom of the sidebar, under the save status. When the sidebar is collapsed it is the icon above Help.",
          "If the folder cannot be reached, you can open the last local copy read-only.",
          "Backups are kept next to the shared book.",
          "To move between books without restarting, open **Settings**, the **Shared book** tab. **Open a shared book…** opens an existing shared book (the current book is saved and closed first). **Switch to a local book…** opens or creates a book in a folder on this computer. **Reopen shared book** appears there, and on the first screen, when you have used a shared book before. Each asks you to confirm first.",
          "**Choose another book** on the shared book startup screen asks before it leaves. fin-app remembers the shared book, so you can reopen it from the first screen or the **Shared book** tab.",
          "If the shared file was replaced outside fin-app (for example copied over by hand), fin-app keeps this computer's last saved copy in the **conflicts** folder next to the shared book before it opens the replacement, and says so in a notice at the top of the window.",
          "The shared folder also holds a small file named **fin-app.db.lastwrite.json**. fin-app uses it to tell its own saves from an outside replacement. Do not delete it; without it fin-app cannot keep that safety copy.",
          "Folders synced by Dropbox, OneDrive or iCloud are not designed for this and are not tested.",
          "An encrypted shared book also has a file named **fin-app.db.keys** in the shared folder. It holds the locked key that lets each computer open the book. Do not delete it.",
        ],
      },
      { kind: "heading", text: "Encrypt your book" },
      {
        kind: "text",
        text: "Encryption turns your book into a file that only opens with your passphrase, your recovery key, or a key this computer remembers. Open **Settings**, the **Security** tab, and click **Encrypt this book…**.",
      },
      {
        kind: "list",
        items: [
          "Choose a long passphrase. The wizard shows how strong it is and only goes on when it is strong enough.",
          "Print or save the **recovery kit** and type two of its groups to confirm. With the recovery key you can set a new passphrase if you forget yours.",
          "**Remember on this computer** opens the book without typing. **Keep a recovery copy on each of my computers** lets you reset a forgotten passphrase without the kit; it is weaker if a laptop without disk encryption is stolen.",
          "If you lose your passphrase, your recovery kit and every recovery copy, the book cannot be opened. Nobody can recover it for you.",
          "fin-app locks after 15 minutes without activity, when the screen locks and when the computer sleeps. Change the time, lock now, change the passphrase or forget this computer in the **Security** tab.",
          "A shared book can be encrypted only after every computer that uses it runs this version or newer. The other computer then asks once for the passphrase. A fin-app older than 0.37.0 cannot open an encrypted book, not even read-only.",
          "The wizard keeps an unencrypted copy named **fin-app.db.plaintext-premigration** next to the book, and older backups stay unencrypted. Delete that copy once the encrypted book opens on every computer.",
        ],
      },
      { kind: "heading", text: "Settings that travel with the book" },
      {
        kind: "text",
        text: "The **default year**, the **backup settings** (including the time of the last backup), the **theme and density**, and the **Outlook** application ID and connected accounts are saved in the book, so every computer that opens it sees the same values. A change on one computer shows on the others the next time they open the book. If a book has none saved yet, the first computer to open it copies its own values in. A book opened read-only shows its values but cannot change them.",
      },
      {
        kind: "text",
        text: "These stay on each computer: the **book location**, the **AI assistant** settings and the **window size and position**. The theme is also remembered on the computer, so the first screens (before a book opens) use the last one you saw.",
      },
      {
        kind: "note",
        text: "After you update to this version, a shared book opens read-only on any computer still running an older fin-app. Update every computer that uses the book. An update can change how the book is stored: once the new version has opened a shared book, an older version opens it read-only.",
      },
    ],
    related: ["getting-started", "import-gnucash", "import-fix"],
    page: { id: "settings", label: "Settings" },
  },
];
