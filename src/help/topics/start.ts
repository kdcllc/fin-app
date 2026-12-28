import type { HelpTopic } from "../types";

export const START_TOPICS: readonly HelpTopic[] = [
  {
    id: "getting-started",
    title: "Getting started",
    section: "Start",
    summary: "The first steps from an empty book to your first report.",
    keywords: ["begin", "first", "welcome", "new", "start", "empty", "setup", "tutorial"],
    body: [
      {
        kind: "text",
        text: "fin-app keeps your money records in a book. The book is one file on your computer that holds all your accounts, transactions and settings. Your records are not sent to any website.",
      },
      { kind: "heading", text: "First start" },
      {
        kind: "text",
        text: "The first time you open fin-app, **Welcome to fin-app** asks where to keep your book. Pick a folder you can find and back up, such as Documents. If a book is already in that folder, fin-app opens it as it is.",
      },
      {
        kind: "list",
        items: [
          "**Choose a folder…** picks a folder for a new book.",
          "**Keep the current location** uses the folder shown on the screen.",
          "**Open a shared book…** uses a book in a network folder that several computers share. See Backups and shared books.",
          "**Reopen shared book** appears when you have used a shared book before and chose another book. You can also switch books later in **Settings**, the **Shared book** tab.",
        ],
      },
      { kind: "heading", text: "From an empty book to your first report" },
      {
        kind: "steps",
        items: [
          "Open the **Dashboard**. While the book is empty it shows **Start here** with one button for each way to begin.",
          "Open **Accounts** and click **New** for each bank, card or loan account you use. Give it a name, choose a parent and a subtype, then click **Create account**. To enter what the account held on a day, select it and click **Opening balance**. Coming from GnuCash or QuickBooks? Use those pages instead, because they bring your accounts with them.",
          "Open **Statements**, click **Choose statement file…**, and pick the file you downloaded from your bank. Choose the account in **Import into**, look over each line, then click the **Import** button.",
          "Open **Accounts**, select the account and click **Reconcile** to check it against the statement. Reconciling means ticking the transactions that appear on your statement until the app and the statement agree.",
          "Open **Reports** to see where the money went, by category, payee and month.",
        ],
      },
      {
        kind: "note",
        text: "To rearrange the Dashboard, click **Customize**. Drag a widget by its bar and drop it on the left half of another widget to place it before that widget, or on the right half to place it after. You can also use the **Move left**, **Move right**, **Move up** and **Move down** buttons on each widget bar, which work from the keyboard. **Wider**, **Hide** and **Reset to default** are there too. Click **Done** when you are finished.",
      },
      {
        kind: "note",
        text: "**Bills to pay** lists overdue bills and those due in the next 14 days, including recurring bills due early next month. Click **Record payment** to add the payment: it is linked to that bill and month, so the bill clears even if you pay a few days early or late. Any other payment to the bill's payee in the bill's month also pays it, whatever the amount. When the amount differs from the usual one, **Recurring bills** shows the amount paid next to the usual amount. A payment added in chat is not linked to a specific bill; it counts toward the payee's recurring bill in its own month, at any amount.",
      },
      {
        kind: "note",
        text: "To ask questions in plain words, set up a local model first. See Set up Ask.",
      },
    ],
    related: ["accounts-and-categories", "import-overview", "reconcile", "reports"],
    page: { id: "dashboard", label: "Dashboard" },
  },
  {
    id: "ubuntu-store",
    title: "The Ubuntu store copy",
    section: "Start",
    summary: "Turn on the permissions the store copy keeps off, and update it.",
    keywords: [
      "ubuntu",
      "snap",
      "store",
      "permission",
      "keyring",
      "password store",
      "usb",
      "update",
    ],
    body: [
      {
        kind: "text",
        text: "The copy of fin-app from the Ubuntu store runs in a sandbox. Three permissions are off until you turn them on. Turn each one on in **App Center**: open fin-app there and go to **Permissions**. Or run the command below in a terminal.",
      },
      {
        kind: "list",
        items: [
          "To keep sign-ins, API keys and the key of an encrypted book in the computer's password store: **sudo snap connect fin-app:password-manager-service**",
          "To open books and statements on USB and other drives: **sudo snap connect fin-app:removable-media**",
          "To lock an encrypted book when the computer sleeps: **sudo snap connect fin-app:login-session-observe**",
        ],
      },
      {
        kind: "text",
        text: "Restart fin-app after you turn a permission on.",
      },
      { kind: "heading", text: "Updates" },
      {
        kind: "text",
        text: "The store updates its copy for you, so **Check for updates** in **Settings** does not install anything. To update now, run **sudo snap refresh fin-app** in a terminal.",
      },
    ],
    related: ["getting-started", "backup-shared"],
    page: { id: "settings", label: "Settings" },
  },
  {
    id: "accounts-and-categories",
    title: "Accounts and categories",
    section: "Start",
    summary: "How accounts and categories hold your money.",
    keywords: ["account", "category", "chart", "parent", "subtype", "opening balance", "close"],
    body: [
      {
        kind: "text",
        text: "Every amount in your book sits in an account. An account is a named place where money is kept or counted. fin-app follows the double-entry method: each transaction moves money out of one account and into another, so the two sides always agree.",
      },
      { kind: "heading", text: "The five kinds" },
      {
        kind: "list",
        items: [
          "**Assets**: what you own, such as a bank account or cash.",
          "**Liabilities**: what you owe, such as a credit card or a loan.",
          "**Income**: where money comes from, such as pay.",
          "**Expenses**: where money goes, such as groceries or rent.",
          "**Equity**: the starting balances. You rarely touch it.",
        ],
      },
      {
        kind: "text",
        text: "Income and expense accounts are your categories. A category sorts your spending, so reports can show how much went to each one. Categories can sit inside other categories, for example Groceries inside Food.",
      },
      { kind: "heading", text: "Add and change accounts" },
      {
        kind: "steps",
        items: [
          "Open **Accounts** and click **New**.",
          "Type a **Name** and choose the **Parent**. The parent decides the kind of account. For a bank account choose Assets and a **Subtype** such as Bank or Savings. For a credit card choose Liabilities and the subtype Credit card.",
          "Click **Create account**.",
          "To change one later, select it and click **Edit**. **Details** shows the bank details you saved for it.",
        ],
      },
      {
        kind: "text",
        text: "You can also add categories and payees under **Manage Entities**, on the **Categories** and **Payees** tabs. To put a category inside another one, choose its **Parent category**. A payee is the person or shop you paid or who paid you. Select an entry to see its transactions beside the list, and double-click an entry or a transaction to edit it.",
      },
      {
        kind: "list",
        items: [
          "A payee you archive leaves the **Payees** list. Under **Filters**, tick **Only archived payees** to list only the archived payees; select one and use **More actions**, **Unarchive** to use it again.",
          "On the **Categories** and **Accounts** tabs, tick **Only closed categories** or **Only closed accounts** to list only the closed ones; select one and use **More actions**, **Reopen** to use it again.",
          "Each payee's details say what uses it, for example **Used by 12 transactions · 2 bills**. A payee used by nothing can be deleted; one that is still used can only be archived or merged.",
          "Under **Filters**, tick **Only possible duplicates** to list active payees that share a name, side by side, so you can merge each copy into the one to keep. Capitals, spaces, punctuation and endings such as **Inc**, **LLC** or a web address ending are ignored, and so is the reference a card statement adds after a `*`: a payee named after a whole card line, like `Northwind Mktp*7Q2XK91 Bellevue WA`, is listed as a copy of **Northwind Mktp**.",
          "The **Payees** list shows the payees used in the period you picked. Type in **Search payees** to find any active payee, including one with no transactions in that period, for example one whose transactions you moved to another payee.",
        ],
      },
      { kind: "heading", text: "Move transactions to another category" },
      {
        kind: "steps",
        items: [
          "Tick the transactions on **Payments** or in the details on **Manage Entities**. In an account's register, click **Select** first.",
          "Click **Move to category…** and choose the category. The window shows the count, the total, the years and what will be skipped.",
          "Confirm. **Undo** in the message puts everything back.",
        ],
      },
      {
        kind: "text",
        text: "Reconciled transactions move too, because only the category changes. A split payment is skipped unless you move its part from inside a category.",
      },
      {
        kind: "text",
        text: "To empty a whole category, select it on **Manage Entities** and use **Merge into…** under **More actions**. Its transactions move, it is closed, and later imports use the category you merged it into.",
      },
      {
        kind: "note",
        text: "**Close account** hides an account you no longer use. Its history stays, and **Reopen account** brings it back. An account with an open sub-account, or one that is built in, cannot be closed.",
      },
    ],
    related: ["getting-started", "register", "import-payees"],
    page: { id: "accounts", label: "Accounts" },
  },
];
