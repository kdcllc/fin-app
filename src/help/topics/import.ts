import type { HelpTopic } from "../types";

export const IMPORT_TOPICS: readonly HelpTopic[] = [
  {
    id: "import-overview",
    title: "Importing your data",
    section: "Import",
    summary: "Which import to use for which file.",
    keywords: ["import", "bring", "load", "upload", "file", "which", "choose"],
    body: [
      {
        kind: "text",
        text: "Importing reads a file and adds its lines to your book. Open **Import**, click **Choose file** and pick the file. fin-app works out what kind of file it is and shows it above the review. If it guessed wrong, click **Not right?** and choose the right kind.",
      },
      {
        kind: "list",
        items: [
          "A statement from your bank or card (PDF, OFX, QFX or CSV): use **Import**.",
          "An Excel workbook of bills, one sheet per year: use **Import**.",
          "Files exported from QuickBooks: use **Import**. Pick all of them together.",
          "A GnuCash book: use **Import**. Linking the book and matching its accounts are in Settings, on the **GnuCash** tab.",
          "A brokerage OFX or CSV file, or the investments of a GnuCash book: use **Import**. Investment files are detected when the Investments module is installed (see Investments).",
          "Past invoices or an invoice tracker workbook: use **Invoices**, then **Import past invoices (xlsx)** or **Import tracker…**. This needs the Business module.",
        ],
      },
      { kind: "heading", text: "What every import does for you" },
      {
        kind: "list",
        items: [
          "It shows you what it found before anything is saved.",
          "It flags lines that look like ones you already have, so you do not add them twice.",
          "It lists every line or cell it could not read. Nothing is dropped without telling you.",
        ],
      },
      {
        kind: "text",
        text: "Start with a small file or one month, so you see how the review screen works. A GnuCash **Full import** and the QuickBooks import back up your book first. The other imports do not, so click **Back up now** in Settings, on the **Backups** tab, before a big one.",
      },
    ],
    related: ["import-statement", "import-spreadsheet", "import-gnucash", "import-quickbooks"],
    page: { id: "import", label: "Import" },
  },
  {
    id: "import-statement",
    title: "Import a bank statement",
    section: "Import",
    summary: "Add the lines of a bank or card statement.",
    keywords: [
      "statement",
      "bank",
      "credit card",
      "qfx",
      "upload",
      "transactions",
      "ofx",
      "download",
      "add",
    ],
    body: [
      {
        kind: "text",
        text: "A statement is the list of money in and out that your bank or card company gives you each month. Importing it saves you typing each line.",
      },
      { kind: "heading", text: "Get the file" },
      {
        kind: "text",
        text: "Sign in to your bank's website and download the statement. OFX and QFX files are the most exact. CSV is a plain table that most banks offer. A PDF is the statement as printed. fin-app accepts PDF, OFX, QFX and CSV.",
      },
      { kind: "heading", text: "Steps" },
      {
        kind: "steps",
        items: [
          "Open **Import**, click **Choose file** and pick the statement. Files are read on this computer. The lines appear as soon as the file is read. A CSV file may first ask you to map its columns (see Import a CSV statement).",
          "In **Import into**, choose the account the statement belongs to. fin-app suggests the account it used before.",
          "Check each line in the **Transactions** table. Choose the payee and category, or leave the suggestion. The **Action** column lets you **Import** a line, **Skip** it, or **Link to existing** when it matches a transaction you already have.",
          "Each line says **Money in** or **Money out**. If a line is marked **Check direction**, make sure it is right. Click **Switch** to change it.",
          "Click the button that reads **Import** and the number of transactions.",
        ],
      },
      { kind: "heading", text: "What fin-app checks for you" },
      {
        kind: "list",
        items: [
          "Lines you already imported are marked **Already imported**, and lines you skipped are marked **Skipped before**.",
          "A line with the same amount within three days of one you have is marked **Matches existing**, so you can link instead of adding it twice.",
          "Payees are matched to the ones you already have. See How payees are matched.",
          "Lines it cannot read are listed under **These rows could not be read**. They are never dropped quietly. For a PDF the list is called **These lines may be missed transactions**.",
        ],
      },
      { kind: "heading", text: "Limits" },
      {
        kind: "text",
        text: "Only statements in US dollars are imported. OFX, QFX and CSV files can be up to 10 MB. A PDF can be up to 25 MB and 60 pages. An investment statement is imported with Investments, when that module is installed.",
      },
      { kind: "heading", text: "After the import" },
      {
        kind: "text",
        text: "Imported lines are marked cleared. A copy of the file is kept next to your book, in a folder named statements. The original is never moved. **Import history** at the bottom of the Import page lists every statement import. Use **Undo** there to take one back. The **Undo** button is not shown while any transaction of that import is reconciled. See Fix an import.",
      },
    ],
    related: ["import-statement-pdf", "import-statement-csv", "import-payees", "import-fix"],
    page: { id: "import", label: "Import" },
  },
  {
    id: "import-statement-pdf",
    title: "Import a PDF statement",
    section: "Import",
    summary: "Read a statement from a PDF file, even a scanned one.",
    keywords: ["pdf", "scan", "scanned", "ocr", "image", "photo", "vision"],
    body: [
      {
        kind: "text",
        text: "A PDF statement is the one your bank prints. Some PDFs hold real text and some are pictures of paper, called scans. fin-app reads both.",
      },
      {
        kind: "steps",
        items: [
          "Download the PDF from your bank. It can be up to 25 MB and 60 pages.",
          "Open **Import**, click **Choose file** and pick the PDF. It is read as soon as you choose it. A line under the file name shows the step, such as **Reading the text layer…** or **Running OCR**. You can click **Cancel** during OCR.",
          "Read the overview. It says **Balances match**, **Balances don't match** or **Balances not found**, and shows the lines it found.",
          "In **Import into**, choose the account, check the lines, and import as for any statement.",
        ],
      },
      { kind: "heading", text: "How it reads the file" },
      {
        kind: "text",
        text: "fin-app reads the text in the PDF first. If its checks pass, it stops there. Otherwise it reads the pages with the **Statements model**, a local Ollama model that can look at images. A scan with no such model is read with OCR, which turns a picture of text into text. If the OCR files are not installed, fin-app downloads them first, about 12 MB.",
      },
      { kind: "heading", text: "Check before you import" },
      {
        kind: "list",
        items: [
          "If the balances do not match or are missing, you must tick **I checked these lines against my statement** before you can import.",
          "Look at **These lines may be missed transactions**. They are lines the reader was not sure about.",
          "To try once more, open **Details** below the transactions and click **Read again**. With a model that can read images, the better result is kept.",
        ],
      },
      {
        kind: "text",
        text: "If no model is ready, the page says why and offers **Check again**. It may show an ollama pull command to copy. **Open AI settings** takes you to Settings. See Set up Ask for installing Ollama.",
      },
      {
        kind: "note",
        text: "The result of a scan is a best guess. Compare the closing balance and a few lines with your statement before you import.",
      },
    ],
    related: ["import-statement", "import-fix", "ask-setup"],
    page: { id: "import", label: "Import" },
  },
  {
    id: "import-statement-csv",
    title: "Import a CSV statement",
    section: "Import",
    summary: "Read a statement from a CSV file that you download from your bank.",
    keywords: ["csv", "download", "comma", "upload", "columns", "mapping", "excel", "delimiter"],
    body: [
      {
        kind: "text",
        text: "A CSV file is a plain table with one transaction on each row. Most banks offer it as a download. Banks lay out their columns differently, so the first time you import one you tell fin-app which column is which.",
      },
      {
        kind: "steps",
        items: [
          "Download the CSV file from your bank. It can be up to 10 MB.",
          "Open **Import**, click **Choose file** and pick it. It should show as **Bank statement**. If it shows as **QuickBooks export**, click **Not right?** and choose **Bank statement**.",
          "Open the **Column mapping** section if it is not open. Check the preview, then set the **Delimiter**, the sign between two columns (comma, semicolon or tab), and tick **First row is a header** if the first row holds titles.",
          "Choose the **Date column** and the **Date format**, such as MM/DD/YYYY or DD/MM/YYYY. Choose the **Description column**. The **Memo column** and **Check number column** are optional.",
          "If the file has one column of amounts, choose **One signed amount column** and then the **Amount column**. If money out and money in are in two columns, choose **Separate debit and credit columns**, then the **Debit column** (money out) and the **Credit column** (money in). Tick **Invert sign** if your money in shows as negative.",
          "Click **Apply mapping**. The lines appear. Choose the account in **Import into** and import as usual.",
        ],
      },
      {
        kind: "text",
        text: "fin-app remembers the mapping for the account. Next time it is applied by itself if the file has the same columns. If the file looks different, the mapping card stays open and says so. A payment described like CHECK 1042 fills the check number on a checking or savings account.",
      },
      {
        kind: "note",
        text: "If the dates look wrong, the **Date format** is usually the cause. Change it and click **Apply mapping** again.",
      },
    ],
    related: ["import-statement", "import-fix"],
    page: { id: "import", label: "Import" },
  },
  {
    id: "import-spreadsheet",
    title: "Import a spreadsheet",
    section: "Import",
    summary: "Bring in an Excel workbook of bill payments, one sheet per year.",
    keywords: ["xlsx", "excel", "spreadsheet", "workbook", "sheet", "bills", "year"],
    body: [
      {
        kind: "text",
        text: "The **Import** page reads an Excel workbook (.xlsx) of bill payments. It expects one layout, so check yours first. A workbook exported from QuickBooks is read as QuickBooks instead.",
      },
      { kind: "heading", text: "The layout it reads" },
      {
        kind: "list",
        items: [
          "One sheet for each year. The sheet name is the four-digit year, such as 2024. Other sheets are skipped, and the page tells you.",
          "The first row is for headings and the first column holds the payee name. Both are skipped as data.",
          "Each payment cell holds the month and day with a slash, such as 03/15, then a dollar sign and the amount. A cell can hold several payments, one after another.",
          "The year in the sheet name becomes the year of every date.",
          "A cell that does not follow this layout is not guessed. It is listed under **Unparsed cells**.",
        ],
      },
      { kind: "heading", text: "Steps" },
      {
        kind: "steps",
        items: [
          "Open **Import**, click **Choose file** and pick the workbook. It shows as **Excel bills workbook**. If it shows as **QuickBooks export**, click **Not right?** and choose **Excel bills workbook**.",
          "If **Unparsed cells** is shown, correct the text in **Fix** and click **Reparse**, or click **Skip cell**. All of them must be fixed or skipped before you can import.",
          "Look at **Editable payment rows**. Each row has a payee, account, category, date and amount. Change what is wrong. An account or category name that is not in your book yet is added to it, so check the spelling.",
          "In the **Duplicate review** column, choose **keep row** or **skip row** for each **Possible duplicate**. Exact duplicates are skipped for you.",
          "Click **Commit import** at the top. It all saves in one step or not at all.",
        ],
      },
      {
        kind: "text",
        text: "If you imported this exact file before, the page warns you. A copy of the file is kept next to your book. Importing from a workbook has no Undo button, so review the rows before you click **Commit import**.",
      },
    ],
    related: ["import-overview", "import-fix", "import-payees"],
    page: { id: "import", label: "Import" },
  },
  {
    id: "import-gnucash",
    title: "Use a GnuCash book",
    section: "Import",
    summary: "Read a GnuCash book into fin-app.",
    keywords: ["gnucash", "book", "move", "switch", "sqlite", "link", "full import"],
    body: [
      {
        kind: "text",
        text: "GnuCash is another bookkeeping program. fin-app can read its file and bring the accounts and transactions into your book. It only reads the GnuCash file and never changes it.",
      },
      { kind: "heading", text: "Get the file" },
      {
        kind: "text",
        text: "Find your book file. fin-app accepts GnuCash books saved as SQLite or as XML, plain or compressed.",
      },
      { kind: "heading", text: "Bring in the whole book" },
      {
        kind: "steps",
        items: [
          "Open **Import**, click **Choose file** and pick the book. If another book is linked, fin-app asks before it links this one.",
          "Click **Full import**, then **Load book**.",
          "Read the **Preview**. It counts the accounts to create or match and the transactions that are new, already imported or overlapping. Use **Match accounts** to match a GnuCash account to one you have or **Create new**.",
          "Under **Overlaps**, choose **Link to existing** or **Import as new** for each. Anything the app could not bring in is listed under **Not imported** with the reason.",
          "Click **Back up and import** and confirm. fin-app backs up your book first.",
        ],
      },
      {
        kind: "text",
        text: "Running the full import again adds only what is new. **Import a date range** is another way: it brings in only the transactions between two dates, from a SQLite book and not an XML one. It needs your accounts matched first: in Settings, on the **GnuCash** tab, link the book on **Link book** and match accounts on **Account mapping**. It does not back up your book, so click **Back up now** in Settings first.",
      },
      { kind: "heading", text: "Push to GnuCash" },
      {
        kind: "text",
        text: "**Push** is the other direction: it adds transactions you entered in fin-app to your GnuCash book. Use it when GnuCash is where you keep your books and you also record things in fin-app. It only adds new transactions. It never changes or deletes what is already in GnuCash.",
      },
      {
        kind: "steps",
        items: [
          "Close GnuCash first. If it has the book open, fin-app stops and tells you.",
          "In Settings, on the **GnuCash** tab, open **Push**. Set **Push from** and click **Check**. **Push from** starts the day after the newest transaction already pushed to this book. If you have not pushed to it yet, it starts the day after the newest transaction imported from GnuCash.",
          "Read the list. Ticked rows are ready. Tick a row marked **May already be in GnuCash** only if you are sure it is not there yet.",
          "Click **Push** and confirm. fin-app backs up the book, writes the transactions and checks them.",
        ],
      },
      {
        kind: "list",
        items: [
          "Push works with a SQLite book only. For an XML book, open it in GnuCash and choose File, Save As, sqlite3.",
          "The backup is saved next to your book, with `.fin-app-backup` in its name. The result shows its exact path.",
          "Skipped rows show the reason: a transaction that came from GnuCash or was already pushed, an investment transaction (share quantities), an account that is not matched to a GnuCash account or is missing in the book, a placeholder account, an unbalanced transaction, accounts in different currencies or not in a currency, a currency that does not use a fraction of 100 (such as yen), or an amount that cannot be written exactly at the account's fraction.",
          "Each book has its own push record. If you link a different GnuCash book, nothing shows as already pushed there. If you move or rename the same book, Check recognises the transactions already in it and does not offer them again.",
          "If GnuCash left a journal or WAL file next to the book, open the book in GnuCash and close it, then push again.",
          "Changes you make in fin-app after a push are not sent. The row shows **Changed since push**, and GnuCash keeps the version it has.",
          "If fin-app stops right after the book was replaced, those transactions show as **May already be in GnuCash** the next time you check.",
          "Do not open GnuCash while a push is running. There is a short moment, when fin-app swaps in the new book, that GnuCash must not be opened.",
        ],
      },
      {
        kind: "note",
        text: "There is no Undo for a GnuCash import. The backup that **Full import** makes first is your way back. See Backups and shared books.",
      },
    ],
    related: ["import-overview", "backup-shared", "import-fix"],
    page: { id: "import", label: "Import" },
  },
  {
    id: "import-quickbooks",
    title: "Import from QuickBooks",
    section: "Import",
    summary: "Move your accounts and history from QuickBooks.",
    keywords: ["quickbooks", "qbo", "iif", "move", "switch", "journal", "intuit", "migrate"],
    body: [
      {
        kind: "text",
        text: "fin-app reads the reports that QuickBooks Online and QuickBooks Desktop export. It cannot read a QuickBooks company file (.QBW), so export the reports below.",
      },
      { kind: "heading", text: "Get the files" },
      {
        kind: "list",
        items: [
          "QuickBooks Online: Reports, Account List, Export to CSV or Excel. Then Reports, Journal with dates set to All Dates, Export to CSV or Excel.",
          "QuickBooks Desktop: File, Utilities, Export, Lists to IIF Files, Chart of Accounts. Then Reports, Accountant and Taxes, Journal, as Excel or CSV.",
        ],
      },
      { kind: "heading", text: "Steps" },
      {
        kind: "steps",
        items: [
          "Open **Import**, click **Choose file** and pick the .iif, .csv or .xlsx files together. They show as **QuickBooks export**. If a file is wrong, click **Choose another file** and pick the right set.",
          "Under **What to import**, choose **Full history** (every account and transaction) or **Accounts + opening balances** (the accounts and one starting balance for each, on a date you choose).",
          "Click **Review import**. Each account is created or matched to one you have. Possible duplicates offer **Link to existing** or **Import as new**. Lines it could not use are listed with the reason.",
          "Click the **Back up and import** button. fin-app backs up your book first and imports in one step.",
        ],
      },
      {
        kind: "text",
        text: "Importing the same files again adds nothing twice. Customer and vendor records, invoices, bills, classes, sales tax, payroll and other currencies are not brought in.",
      },
      {
        kind: "note",
        text: "Import one QuickBooks company into one book. Do not import full history later for a company you brought in with opening balances, or the balances count twice. There is no Undo, so keep the backup.",
      },
    ],
    related: ["import-overview", "backup-shared", "import-fix"],
    page: { id: "import", label: "Import" },
  },
  {
    id: "import-payees",
    title: "How payees are matched",
    section: "Import",
    summary: "How imported names turn into the payees you already have.",
    keywords: ["payee", "match", "merchant", "name", "matched", "remembered", "merge", "shop"],
    body: [
      {
        kind: "text",
        text: "A payee is the shop or person on the other side of a transaction. A bank writes names in its own way, such as a store name with a store number. On import, fin-app tries to turn that text into a payee you already have. On a card line it looks only at the shop part before the `*`, so a payee named **Northwind** matches `NORTHWIND*7Q2XK91 BELLEVUE WA`.",
      },
      {
        kind: "list",
        items: [
          "**Matched**: the name is a clear match for one of your payees. It is filled in for you.",
          "**Remembered**: you chose a payee for this text before, so fin-app uses it again.",
          "**Suggested**: a few close payees are offered in the payee list. You choose.",
          "**New payee**: nothing matched, so this name is not one of your payees yet. For a card line such as `Northwind Mktp*7Q2XK91 Bellevue WA`, the new payee is named after the shop (`Northwind Mktp`), not the whole line, so the reference that changes with every charge does not make a new payee each time.",
        ],
      },
      {
        kind: "text",
        text: "The statement's own text stays visible, so you can see what the bank wrote. When you choose a payee yourself, fin-app remembers it for the next import.",
      },
      { kind: "heading", text: "Save time" },
      {
        kind: "list",
        items: [
          "When you change a payee or category, a button such as **Apply to 3 similar lines** appears. It copies your choice to the other lines with the same name.",
          "On **Manage Entities**, **Payees** tab, select a payee and use **More actions**, **Merge into another payee** to join two payees. The name of the payee you merge away is remembered for later imports.",
        ],
      },
    ],
    related: ["import-statement", "import-fix", "accounts-and-categories"],
  },
  {
    id: "import-fix",
    title: "Fix an import",
    section: "Import",
    summary: "What to do when lines are missing, wrong or added twice, and how to undo.",
    keywords: [
      "fix",
      "wrong",
      "missing",
      "unparsed",
      "undo",
      "duplicate",
      "same",
      "error",
      "mistake",
    ],
    body: [
      { kind: "heading", text: "Lines that could not be read" },
      {
        kind: "text",
        text: "Lines the reader could not understand are listed on the review screen: **These rows could not be read** for OFX, QFX and CSV, **These lines may be missed transactions** for PDF, **Unparsed cells** on the Import page, and **Lines not imported** for QuickBooks. On the Import page you can correct the text and click **Reparse**. Other lines are not imported, so add them by hand in the register if you need them.",
      },
      { kind: "heading", text: "Undo a statement import" },
      {
        kind: "steps",
        items: [
          "Open **Import** and find the import in **Import history** at the bottom of the page.",
          "Click **Undo** and confirm. The transactions it created are deleted and the ones it linked are restored.",
          "Import the file again with the right choices.",
          "An undone import has a **Delete** button: it removes the import from the history and deletes its archived file, unless another import uses the same file.",
        ],
      },
      {
        kind: "text",
        text: "If there is no **Undo** button, a transaction of that import is reconciled. Open the account's register, click the **y** in the **R** column of those lines and confirm. Then **Undo** is back.",
      },
      { kind: "heading", text: "What cannot be undone" },
      {
        kind: "list",
        items: [
          "Excel workbook imports have no **Undo** button.",
          "GnuCash and QuickBooks imports have no **Undo** button either. A GnuCash **Full import** and the QuickBooks import make a backup first, which you can restore in Settings, on the **Backups** tab. A GnuCash **Import a date range** makes no backup.",
          "A restore replaces the current book, so changes made after the backup are lost.",
        ],
      },
      { kind: "heading", text: "Common problems" },
      {
        kind: "list",
        items: [
          "Money in shows as money out, or the other way round: switch the line's direction before you import. If you already imported, undo that import and import the file again.",
          "Everything is marked **Already imported**: the file was imported before. Nothing is added twice.",
          "Dates look wrong in a CSV file: change the **Date format** in **Column mapping**.",
          "A payee is wrong: choose another in the payee list, or fix it later in the register.",
        ],
      },
    ],
    related: ["import-overview", "register", "backup-shared"],
  },
  {
    id: "statements",
    title: "Statement library",
    section: "Import",
    summary: "Keep every account's statements, see missing months and search them with Ask.",
    keywords: [
      "statement",
      "statements",
      "library",
      "store",
      "archive",
      "month",
      "missing",
      "attach",
      "index",
      "embed",
      "search",
      "pdf",
    ],
    body: [
      {
        kind: "text",
        text: "The statement library keeps the statement files of each bank and card account, one set per month, in your book's archive. Files stay on this computer.",
      },
      { kind: "heading", text: "Where to add statements" },
      {
        kind: "list",
        items: [
          "**Import**: the first card, **Bank or card statement**. Pick the account, then **Import transactions** to read the file into the register, or **Store statement only** to keep the file without importing it.",
          "**Accounts** and the register: the **Statements** button of an account opens its month grid. Drop files there or use **Upload**.",
          "**Reconcile**: **Attach statement** stores a file for the account, with the month of the statement date and the ending balance you entered. **Statement on file** and **View** show it again.",
          "**Dashboard**: the **Statements** card lists the accounts that have statements and how many of the last three months are missing. **Upload statements** opens the Import page.",
        ],
      },
      { kind: "heading", text: "Statements already in the folder" },
      {
        kind: "text",
        text: "When you open an account's **Statements**, the grid adds what is missing: statements imported into that account and statement files already in its folder, `statements/<account>/<year>/` next to your book. Each goes to its month, read from the file name or the statement text, or under **Month not set**. A note says how many were added. Files are never moved or changed, and files of imports you undid are left out.",
      },
      {
        kind: "text",
        text: "A statement you remove is not added back automatically. Upload or import the same file again to bring it back. In Settings, on the **AI assistant** tab, **Add imported statements** adds the imported statements of all accounts at once and leaves out ones you removed; it does not look in the folders.",
      },
      { kind: "heading", text: "Ask over your statements" },
      {
        kind: "steps",
        items: [
          "Install an embedding model in Ollama, for example `ollama pull nomic-embed-text`.",
          "In Settings, on the **AI assistant** tab, choose it as the **Embed model** and click **Save**.",
          "Click **Index statements**. The line **Indexed 3 of 12** shows the progress. A file that fails is tried again next time.",
          "Ask a question about a statement. The answer cites the page, and clicking the citation opens it.",
        ],
      },
      {
        kind: "note",
        text: "Searching runs only on this computer with your local Ollama. Scanned pages with no text need the OCR models. If you change the embed model, index the statements again.",
      },
    ],
    related: ["import-overview", "import-statement", "reconcile", "ask-setup"],
    page: { id: "import", label: "Import" },
  },
];
