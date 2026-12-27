import type { HelpTopic } from "../types";

export const BUSINESS_TOPICS: readonly HelpTopic[] = [
  {
    id: "business-start",
    title: "Business: first steps",
    section: "Business",
    summary: "Install the Business module and set up your first business.",
    keywords: [
      "business",
      "module",
      "setup",
      "turn on",
      "company",
      "freelance",
      "enable",
      "profile",
    ],
    body: [
      {
        kind: "text",
        text: "The Business module adds invoices, estimates, customers, a time log, receivables and business reports to fin-app. Install it first on **Settings → Modules**. Its pages show in the menu once it is installed.",
      },
      {
        kind: "steps",
        items: [
          "If Business is not installed yet, open **Settings → Modules** and click **Install** next to **Business**.",
          "Open **Business settings** in the Business group, and add your business.",
          "On the **Profile** tab enter the **Business name**, and add the legal name, address and logo if you want them on invoices.",
          "On the **Tax & accounts** tab choose the **Legal structure**, which sets the tax form. Then choose the **Business accounts**, the bank and card accounts that belong to this business, and the **Deposit accounts**, where customers pay you.",
          "Use the other tabs when you need them: **Invoices & estimates** for numbering and terms, **Email**, **Late fees** and **Custom fields**.",
          "Click **Create business**. The business pages appear in the sidebar.",
        ],
      },
      {
        kind: "text",
        text: "To keep your existing invoice numbers going, open **Invoices & estimates**, click **Match my existing invoice numbers**, type your most recent number (for example INV-2026-0042) and its date, then click **Use this pattern and continue from 43**. **What the tokens mean** lists {YYYY}, {YY}, {MM}, {CUST} and {SEQ:n}.",
      },
      {
        kind: "text",
        text: "Business settings has a **Categories** tab too. It appears once the business is saved. It decides which spending categories count as business. See Business categories.",
      },
      {
        kind: "note",
        text: "Spending from a business account counts as a business expense, unless the category or the transaction has its own setting. Check the accounts you choose.",
      },
    ],
    related: ["business-invoices", "business-expenses", "business-categories"],
    page: { id: "settings", label: "Settings" },
  },
  {
    id: "business-invoices",
    title: "Invoices",
    section: "Business",
    summary: "Make, send and track invoices, and link their payments to deposits.",
    keywords: [
      "invoice",
      "customer",
      "estimate",
      "paid",
      "bill",
      "receivable",
      "send",
      "pdf",
      "donate",
      "nonprofit",
      "in-kind",
    ],
    body: [
      {
        kind: "text",
        text: "An invoice is a bill you send to a customer. Add the customer on the **Customers** page first.",
      },
      {
        kind: "steps",
        items: [
          "Open **Invoices** and click **New invoice**.",
          "Choose the **Customer**. Add lines with **Add hourly line**, **Add item line** or **Add expense line**. Set the **Tax (%)** and a **Discount** if needed.",
          "Click **Save draft**. A draft can still be changed with **Edit draft**.",
          "Open the invoice and click **Issue**. It gets its number.",
          "Click **Send**. A review window opens with the customer's billing emails in **To** (add more, separated by commas), the subject, the message and the PDF. With an Outlook account connected in **Business settings**, **Email** tab, **Send** sends it and marks the invoice sent. Otherwise **Open in mail program** opens a draft; attach the PDF yourself, then click **Mark sent**.",
        ],
      },
      {
        kind: "text",
        text: "To see exactly what the customer will get, use **Send to me** in the review window (shown when an Outlook account is connected). **Send test to** starts with your Outlook account address (the From address shown); type any other address you like. It sends the subject, message and PDF/Excel files as they are on screen, with **[Test]** in front of the subject, to that address only. A test is never recorded: the invoice is not marked sent, and the files stay deletable. The address is not saved.",
      },
      {
        kind: "text",
        text: "On an invoice or estimate, **Documents** lists every generated PDF and Excel version. Click **Delete** beside a version that was never emailed to remove it, after confirming; the file is removed from the archive folder (unless another record uses the same file) and from the list, and you can generate it again. A version that was emailed shows **Emailed** instead and is kept, and so are files you attached yourself. Files made before 0.50.0 are kept only for the version(s) that went out with the invoice when it was sent or reminded (the newest PDF and Excel at that time); other older versions can be deleted. If the file was saved from another computer and isn't found on this one, the version stays listed; delete it on the computer that saved it.",
      },
      {
        kind: "text",
        text: "Clicking an invoice in the list opens it in its own tab, like an account register, so the list keeps its filters. Each invoice gets one tab; **Back to invoices** or the tab's close button closes it. The **Lines** table ends with the total quantity and amount.",
      },
      { kind: "heading", text: "Get paid" },
      {
        kind: "text",
        text: "When money arrives, click **Link a deposit** to tie the invoice to the deposit in your bank account, or **Record payment** when there is no deposit to link. The **Deposits & Matching** page suggests matches. Link every payment to its deposit. Without the link the same income can be counted twice in your reports.",
      },
      {
        kind: "text",
        text: "**More actions** has Duplicate, Credit note, Donate, Write off, Void, Make recurring and Delete invoice. Delete invoice works only when the invoice has no payments or credit notes. **Receivables** shows what is overdue and suggests late fees.",
      },
      {
        kind: "text",
        text: "A recurring schedule copies an invoice into a new draft on its run date. Monthly schedules keep their day of the month (an invoice on the 31st runs on the last day of shorter months, then on the 31st again). If you void the invoice a schedule copies, the schedule pauses itself and says why. On the voided invoice choose **Resume schedule**, pick another invoice of the same customer and a next run date, or delete the schedule. A customer can have its own late fee: in **Edit customer**, tick **Use this customer's own late fee**.",
      },
      { kind: "heading", text: "Donate work to a nonprofit" },
      {
        kind: "steps",
        items: [
          "Issue the invoice as usual, so the nonprofit sees the value of the work.",
          "Open **More actions** and click **Donate**. The amount starts at the balance; enter less to give only part of it.",
          "Under **Given by**, choose **Me personally** or **A business** and pick the business. Add a note and the date if you want, then click **Donate**.",
          "The donation shows under **Credit notes** as a donation. Click **Out-of-pocket costs** to link transactions for money you spent on the work, such as supplies.",
        ],
      },
      {
        kind: "text",
        text: "A donation lowers the balance like a credit note. Nothing is added to your accounts and it is not counted as income. **Business Reports**, **In-kind giving** tab, totals your donated work for the year by customer, with hours, personal and business giving and the linked costs, and can export it.",
      },
      {
        kind: "note",
        text: "The value of your donated time is not a tax deduction (IRS Publication 526). Money you spent on the work that nobody paid you back for, and that you spent only because of the work, may be. Ask your tax adviser.",
      },
      { kind: "heading", text: "Remind customers" },
      {
        kind: "steps",
        items: [
          "On an overdue invoice, click **Send reminder** next to **Send**.",
          "On **Receivables**, click **Remind** on an overdue invoice.",
          "On **Customers**, click **Remind all overdue** to send one email that lists all of a customer's overdue invoices with their PDFs, or **Email statement** to send the statement.",
          "Each one opens the same review window. A reminder is recorded on the invoice only after it was sent, or after you open it in your mail program.",
        ],
      },
      {
        kind: "text",
        text: "To send with Outlook, open **Business settings**, choose the business, open the **Email** tab, enter the application (client) ID and click **Connect Outlook…**. Click **Test connection** to check the sign-in without sending anything, or **Send test email** to send a short email to your own address, or type another address in **Send test email to** first. To send from an alias of the account (a second address of the same Microsoft account), enter it in **Send as (alias)** and click **Save**; add the alias to the Microsoft account first, and leave the field blank to send as the account itself. The test email then goes out from the alias, so check that it shows the alias as the sender. The ID, the account and the sign-in are saved in the book, so every computer that opens the book can send without signing in again; anyone who can open or copy the book file can send as that account until you click **Disconnect**.",
      },
      {
        kind: "text",
        text: "The **Email** tab also lists the **Email templates** for invoices, reminders and estimates, each marked **Default** or **Customized**. Double-click one (or select it and press Enter, or click **Edit**) to change its subject and text. Buttons such as **{customer}** and **{total}** insert a placeholder, and the **Preview** beside them shows the email filled with sample values. Click **Done**, then **Save business**. A blank field uses the default.",
      },
      {
        kind: "note",
        text: "An invoice number is never reused after you delete an invoice.",
      },
    ],
    related: ["import-invoices", "business-start", "business-expenses"],
    page: { id: "invoices", label: "Invoices" },
  },
  {
    id: "business-expenses",
    title: "Business expenses",
    section: "Business",
    summary: "Which spending counts as business expenses, and how to fix one.",
    keywords: ["expense", "spend", "cost", "receipt", "personal", "not business", "deduct"],
    body: [
      {
        kind: "text",
        text: "**Business Reports** shows a business's expenses on the **Profit & loss** and **Expenses** tabs, and on the **Tax** tab by form line. Each expense counts for one business, decided in this order.",
      },
      {
        kind: "steps",
        items: [
          "A choice on the transaction itself. In a register, select the transaction and click **Business…**. Choose **Automatic**, **Not business** or a business. The choice covers the whole payment.",
          "The business setting of the category. See Business categories.",
          "The account that paid. A payment from one of the business's accounts counts for that business.",
        ],
      },
      { kind: "heading", text: "The Expenses tab" },
      {
        kind: "text",
        text: "It shows the top categories as a chart, totals by category and by payee, and the transactions behind them. Click **Not business** on a transaction to take it out. A message with **Undo** lets you put it back. The **Business setting** column changes a category's setting right there.",
      },
      {
        kind: "text",
        text: "If a business has no accounts and no marked categories, the tab says so and offers **Open Business settings**. Choose its accounts on **Tax & accounts**, or mark categories on **Categories**.",
      },
    ],
    related: ["business-categories", "business-tax", "receipts"],
    page: { id: "business-reports", label: "Business Reports" },
  },
  {
    id: "receipts",
    title: "Receipts",
    section: "Business",
    summary: "Keep the receipt behind each expense and see which business expenses have none.",
    keywords: ["receipt", "receipts", "photo", "scan", "missing", "evidence", "audit", "proof"],
    body: [
      {
        kind: "text",
        text: "The **Receipts** page keeps receipt files in your book folder, under **receipts**, sorted by business (or Personal) and year. Each receipt can be linked to the transaction it documents, so a business expense has its proof next to it.",
      },
      { kind: "heading", text: "Add receipts" },
      {
        kind: "steps",
        items: [
          "Open **Receipts** and choose the business in **Business**. New receipts go to that business, or to your default business when **All** is chosen.",
          "Click **Add Receipts…** and choose PDF files or photos (JPG or PNG). The app reads each one and fills in the merchant, date and total.",
          "If a PDF has more than one page, for example several receipts scanned together, a window shows each page with **Starts a new receipt** ticked where the app thinks a receipt begins. Each page starts a receipt unless it has no date and the receipt before it has no total yet. Check the merchant, date and total shown for each receipt, change the ticks, then click **Save receipts**. Each receipt is saved as its own PDF; your scanned file is not changed. Click **Keep as one receipt** to store the PDF whole, or **Skip this file**.",
          "If one page holds several receipts, click **Several receipts on this page** and drag a box around each receipt, or click **Side by side** or **Top and bottom**. When the app can tell the receipts apart from their text, the boxes are already drawn (also for a one-page PDF), and **Suggest boxes** draws them again. Each box is saved as its own receipt with only the text inside it. Click **One receipt on this page** to remove the boxes.",
          "A photo (JPG or PNG) of several receipts opens the same window when the receipts can be told apart, and each box is saved as its own picture.",
          "Already added a scan or photo that holds several receipts? Select it and click **Split into Several Receipts…**. The receipts you mark replace it in the list; the original file stays in the folder. Unlink the receipt from its transaction first.",
          "Click a receipt, or its **Edit** button, to open it in a window over the list and check those details against the file. Add the business purpose in **Notes**, then click **Save Receipt**. The file is renamed to match, for example **2026-04-02 Blue Heron Cafe.pdf**: the date, then the payee (or the merchant when no payee is set). A changed business or year moves it to that folder.",
        ],
      },
      {
        kind: "note",
        text: "Photos and scanned PDFs are read with OCR, which you install once in Settings. Without it the receipt is still kept, with empty details you can type in.",
      },
      { kind: "heading", text: "Link a receipt to its transaction" },
      {
        kind: "text",
        text: "Under **Transaction**, a receipt suggests transactions with the same total within a week, the same payee first. Click **Link**. A linked receipt shows **Open in Register** and **Unlink**. If there is no match, attach the receipt in **Ask** and say Record this receipt to add the transaction split by category.",
      },
      { kind: "heading", text: "Missing receipts" },
      {
        kind: "text",
        text: "The **Missing Receipts** tab lists a business's expenses for a year that have no receipt linked. Business expenses follow the same rules as **Business Reports**. Tick the 75-dollar box to show only the expenses the IRS generally expects a receipt for: lodging of any amount, and most travel, meal, gift and transport costs of 75 dollars or more. Click **Attach Receipt…** on a row to add a receipt already linked to it.",
      },
      {
        kind: "list",
        items: [
          "The same file is never added twice.",
          "**Delete Receipt** removes it from the list; the file stays in the folder.",
          "The **index.csv** file in the receipts folder lists every receipt, so the folder stays readable without the app.",
          "This is not tax advice. Ask a tax professional what records you need.",
        ],
      },
    ],
    related: ["business-expenses", "ask", "business-tax"],
    page: { id: "receipts", label: "Receipts" },
  },
  {
    id: "business-categories",
    title: "Business categories",
    section: "Business",
    summary: "Mark which expense categories count as business.",
    keywords: [
      "category",
      "categories",
      "sort",
      "group",
      "mark",
      "personal",
      "automatic",
      "never",
      "always",
    ],
    body: [
      {
        kind: "text",
        text: "A category is a group for spending, such as Office supplies. You can say that a category always belongs to a business, never does, or follows its parent. The setting is only for expense categories. Income categories are not changed.",
      },
      { kind: "heading", text: "The three settings" },
      {
        kind: "list",
        items: [
          "**Automatic**: the category follows the nearest parent category that has a setting. If none has one, the account that paid decides.",
          "**Always** followed by a business name: spending in this category counts for that business, whichever account paid.",
          "**Never business**: spending in this category counts for no business, even when a business account paid.",
        ],
      },
      {
        kind: "text",
        text: "Subcategories are Automatic at first, so marking a parent covers everything inside it. **Uncategorized** takes no setting, because money coming in on it counts as income.",
      },
      { kind: "heading", text: "What wins when settings disagree" },
      {
        kind: "steps",
        items: [
          "A choice on the transaction (**Business…** in the register) beats everything and covers the whole payment.",
          "Then the category's own setting. If that is Automatic, the setting of the nearest parent category that has one.",
          "Then the account that paid.",
        ],
      },
      {
        kind: "text",
        text: "A payment split between categories is decided line by line. One part can be business while another is personal.",
      },
      { kind: "heading", text: "Getting a new category into the business reports" },
      {
        kind: "steps",
        items: [
          "Open **Business settings**, **Categories** tab, and add the category or click it to edit.",
          "Set **Purpose** to the business. A **Tax line** alone does not do it: with Purpose set to **Personal**, the tax line is a personal one and the category stays out of the business reports.",
          "Pick the **Tax line** from the business's tax form, then save. Spending in the category for the report's year then shows in **Profit & loss**, **Expenses** and **Tax**.",
        ],
      },
      {
        kind: "text",
        text: "The reports name a category by its path without the top-level Expenses or Income, for example **Office supplies:Paper**.",
      },
      { kind: "heading", text: "Where to change it" },
      {
        kind: "list",
        items: [
          "**Business settings**, **Categories** tab. Search, filter with **Show**, tick several rows and use **Set selected to…**. Changes save at once, and **Undo** appears in the message.",
          "**Accounts**: select a category and click **Details**. The setting is **Business use of** and the category name.",
          "**Business Reports**, **Expenses** tab: the **Business setting** column.",
          "**Manage Entities**, **Categories** tab. Choose a **Purpose** when you add or edit a category, or tick several and use **Set purpose…**.",
        ],
      },
      { kind: "heading", text: "Categories by purpose" },
      {
        kind: "text",
        text: "Once you have a business, **Manage Entities**, **Categories** tab groups your categories: one group for each business, then **Personal**, then **Needs review**. **Personal** is the same as **Never business**. **Needs review** holds categories that are still Automatic, such as ones you imported. They stay there until you sort them, and your reports do not change before that.",
      },
      {
        kind: "steps",
        items: [
          "Choose the business's tax treatment in **Business settings**, **Tax & accounts**.",
          "On **Manage Entities**, **Categories** tab, click **Add tax categories…** and tick the lines of its tax form you need. Each one becomes a category on that line.",
          "Tick categories under **Needs review** and click **Set purpose…** to sort them together.",
        ],
      },
      { kind: "heading", text: "Suggestions" },
      {
        kind: "text",
        text: "On the **Categories** tab, categories with the word business in their name are listed as suggestions. Nothing changes until you click **Mark as business**. **Not now** hides the list for this session.",
      },
      {
        kind: "note",
        text: "These settings cover the whole book, and they change past years too. Profit & loss, Expenses and Tax for every year follow the setting you have now.",
      },
    ],
    related: ["business-expenses", "business-tax", "accounts-and-categories"],
    page: { id: "business-settings", label: "Business settings" },
  },
  {
    id: "business-tax",
    title: "Business tax",
    section: "Business",
    summary: "Tax lines and tax reports for the business. This is not tax advice.",
    keywords: ["tax", "schedule", "txf", "line", "return", "form", "1099", "deduction"],
    body: [
      {
        kind: "note",
        text: "This helps you prepare a return. It is not a tax return and not tax advice. Ask a tax professional about your own situation.",
      },
      {
        kind: "text",
        text: "The **Tax** tab in **Business Reports** sorts a year's income and expenses onto the lines of your tax form. Profit is the same as on Profit & loss.",
      },
      {
        kind: "steps",
        items: [
          "In **Business settings**, on **Tax & accounts**, choose the **Legal structure** and, if it offers a choice, **Taxed as**. Together they set the form that is filed: Schedule C, Form 1065, Form 1120-S or Form 1120.",
          "Open **Business Reports** and the **Tax** tab. Choose the year and the **Basis**, **Cash** or **Accrual**.",
          "Look at **Needs a tax line**. These items have no line yet. Choose a line for each and click **Set line**. Choosing alone saves nothing.",
          "Export with **Export CSV**, **Export XLSX** or **Export PDF**. **Export TXF** is offered for Schedule C only.",
        ],
      },
      {
        kind: "text",
        text: 'A line comes from your own choice for the item, or else from the tax line of its account. For 2026, Forms 1120 and 1120-S use the 2025 line numbers, so check them against the 2026 forms. The report does not cover K-1s, depreciation or balance sheets. The exports end with a statement that lists what makes up an "other" line, such as **Other deductions** on Form 1065. Forms other than Schedule C have no line for meals, so meals go there at the full amount.',
      },
      {
        kind: "text",
        text: "Business Reports also has **Revenue**, **1099**, **Year-End Income** and **Tracker export** tabs.",
      },
    ],
    related: ["business-categories", "reports"],
    page: { id: "business-reports", label: "Business Reports" },
  },
  {
    id: "import-invoices",
    title: "Import invoices",
    section: "Business",
    summary: "Bring in past invoices or an invoice tracker workbook.",
    keywords: ["import", "invoice", "tracker", "xlsx", "past", "workbook", "excel", "history"],
    body: [
      {
        kind: "text",
        text: "Two importers on the **Invoices** page bring in invoices you made elsewhere. Both need a business and nothing is saved until you confirm.",
      },
      { kind: "heading", text: "Import a tracker workbook" },
      {
        kind: "steps",
        items: [
          "Click **Import tracker…**, then **Choose .xlsx file…** and pick the workbook. Choose the **Customer**.",
          "Tick the sheets to include. The best match is ticked for you. Click **Next**.",
          "On **Columns**, check which column holds the invoice date, number, paid date and amounts, and click **Next**.",
          "On **Review**, read the rows and the **Unparsed cells** list. Every cell is either imported or listed there.",
          "Click **Commit import**. It suggests links to your deposits and can be run again safely.",
        ],
      },
      { kind: "heading", text: "Import past invoices (xlsx)" },
      {
        kind: "steps",
        items: [
          "Click **Import past invoices (xlsx)**, then **Choose invoice files…**. Each file holds one invoice. Click **Next**.",
          "On **Review**, check the invoice number, date, customer and lines. Choose a customer if it says it is excluded. An invoice number that already exists is skipped.",
          "Click **Import**.",
        ],
      },
      {
        kind: "note",
        text: "Neither importer has an Undo button. **Delete invoice** removes an imported invoice once its payments are deleted. This cannot be undone.",
      },
    ],
    related: ["business-invoices", "import-fix"],
    page: { id: "invoices", label: "Invoices" },
  },
];
