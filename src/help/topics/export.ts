import type { HelpTopic } from "../types";

export const EXPORT_TOPICS: readonly HelpTopic[] = [
  {
    id: "export",
    title: "Export to GnuCash, QuickBooks or TurboTax",
    section: "Books",
    summary: "Write your transactions to a file another program can read.",
    keywords: [
      "export",
      "qif",
      "iif",
      "csv",
      "gnucash",
      "quickbooks",
      "turbotax",
      "save",
      "file",
      "customers",
    ],
    body: [
      {
        kind: "text",
        text: "Open **Export**, under Data. Choose the **From** and **To** dates (the last full year is filled in) and tick the accounts to export. Each card below writes one kind of file. Exporting only reads your book, so it also works on a read-only book. fin-app does not remember what you exported before, so the dates decide what goes into the file.",
      },
      { kind: "heading", text: "GnuCash" },
      {
        kind: "steps",
        items: [
          "Click **Export QIF…** and choose where to save the file.",
          "In GnuCash, open **File**, then **Import**, then **Import QIF**, and choose the file.",
        ],
      },
      { kind: "heading", text: "QuickBooks" },
      {
        kind: "steps",
        items: [
          "QuickBooks Desktop: click **Export IIF for QuickBooks Desktop…** and save the file. In QuickBooks, open **File**, then **Utilities**, then **Import**, then **IIF Files**. With the Business module installed the file also holds your customers.",
          "QuickBooks Online: pick one bank or card account, click **Export CSV for QuickBooks Online…** and save the file. In QuickBooks Online, open **Transactions**, then **Bank transactions**, then **Upload from file**.",
        ],
      },
      {
        kind: "note",
        text: "In the Online file a card charge is a negative amount. If QuickBooks Online shows card charges the wrong way round, use the sign option when you upload. In the Desktop file, names with accents may not import correctly.",
      },
      { kind: "heading", text: "TurboTax" },
      {
        kind: "text",
        text: "Click **Export TXF…**, choose the tax year and save the file. TurboTax reads it with **Import** in its tax-data step.",
      },
      { kind: "heading", text: "What is left out" },
      {
        kind: "list",
        items: [
          "Holding accounts (shares and metals) are always left out.",
          "Brokerage cash accounts are left out only while the Investments module is installed. Without it they export as ordinary asset accounts.",
          "A transaction that touches a left-out account is left out whole.",
          "Invoices and payments are not exported yet. Customers are, in the QuickBooks Desktop file, while the Business module is installed.",
        ],
      },
      {
        kind: "text",
        text: "After each export the page shows the file name, how many transactions it holds and every account that was left out, with the number of transactions. If nothing falls in the dates and accounts you chose, no file is written.",
      },
    ],
    related: ["import-overview", "investments", "business-start"],
    page: { id: "export", label: "Export" },
  },
];
