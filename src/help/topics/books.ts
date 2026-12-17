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
        text: "Each row is a payee and each column is a month, with totals. Use **Previous year**, **Next year** or **Year** to move. Payees with no payments that year are hidden. Tick **Show all payees** to see them all.",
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
          "Your changes are saved to the shared folder every 5 minutes, when you close and when you use **Save to share**.",
          "If the folder cannot be reached, you can open the last local copy read-only.",
          "Backups are kept next to the shared book.",
          "Folders synced by Dropbox, OneDrive or iCloud are not designed for this and are not tested.",
        ],
      },
      {
        kind: "note",
        text: "An update can change how the book is stored. Once a shared book has been opened by the new version, update every computer that uses it. An older version opens it read-only.",
      },
    ],
    related: ["getting-started", "import-gnucash", "import-fix"],
    page: { id: "settings", label: "Settings" },
  },
];
