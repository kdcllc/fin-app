import type { HelpTopic } from "../types";

export const ASK_TOPICS: readonly HelpTopic[] = [
  {
    id: "ask",
    title: "Ask about your money",
    section: "Ask",
    summary: "Ask questions about your books in plain words.",
    keywords: ["ask", "question", "chat", "assistant", "ai", "attach", "files", "answer"],
    body: [
      {
        kind: "text",
        text: "**Ask** is a chat with an assistant that can read your book. Type a question the way you would say it, such as how much you spent on a category last year. The answer names the transactions it came from.",
      },
      {
        kind: "steps",
        items: [
          "Set up a local model once. See Set up Ask. Until then the page shows **Set up Ask** and you can still read help.",
          "Open **Ask** and type your question in the box. Enter sends it and Shift+Enter adds a line. **Stop** ends an answer that is still coming.",
          "Read the answer. Check the figures that matter, because answers can be wrong.",
          "Your chats are saved in the book. **New chat** starts a fresh one, and **Search chats** finds an old one.",
        ],
      },
      { kind: "heading", text: "Attach files" },
      {
        kind: "text",
        text: "**Attach files** adds up to 5 files to a question: PDF, Excel, CSV, OFX, QFX, text or image files, each up to 10 MB. They are read on this computer, and only their names are saved with the chat. An image needs a model that can read images.",
      },
      { kind: "heading", text: "How to questions" },
      {
        kind: "text",
        text: "Ask how to do something in fin-app, such as importing a statement, and the assistant answers from these help topics and gives buttons to open them. Those topics also open without a model.",
      },
      {
        kind: "text",
        text: "Where the question is unclear, the assistant may ask which meaning you intended. Choose an answer, or type your own. If a business exists, it can read customers, invoices and receivables, and prepare an action such as a new invoice. A prepared action is written only when you click **Confirm**.",
      },
      { kind: "heading", text: "Record payments, receipts and donations" },
      {
        kind: "list",
        items: [
          "**Bill payments.** Attach a payment confirmation and say Record this bill payment. The card shows the payee, the bill month and whether it links a transaction already in your books or adds a new payment.",
          "**Receipts.** Attach a receipt and say Record this receipt. Items are grouped by category, with tax and tips included so they add up to the total. The matching imported transaction is split, or a new one is added. Receipts kept on the **Receipts** page can be recorded too, and are linked to the transaction.",
          "**Donations.** Name an invoice to donate to a nonprofit, say whether you give it personally or a business does, and name any out-of-pocket costs to link.",
          "**Accounts and transactions.** Ask the assistant to create an account (name, parent such as Liabilities, kind, and an optional opening balance) or to add a payment, a deposit or a transfer between your own accounts. The card shows exactly what will be created; nothing is saved until you click **Confirm**.",
          "If the payee, category or paying account is not clear, the assistant asks you first instead of guessing.",
          "A payment added in chat is not linked to a specific bill. It counts toward the payee's recurring bill in its own month, at any amount.",
        ],
      },
      {
        kind: "note",
        text: "The assistant cannot change your records on its own. A payment, receipt, donation or other business action is written only when you click **Confirm**, and other changes only when you click **Commit accepted** on Proposals. It never sees the bank details you saved for an account.",
      },
    ],
    related: ["ask-setup", "proposals", "receipts", "statements"],
    page: { id: "ask", label: "Ask" },
  },
  {
    id: "ask-setup",
    title: "Set up Ask",
    section: "Ask",
    summary: "Install Ollama and choose a local model so Ask can answer.",
    keywords: [
      "ollama",
      "model",
      "setup",
      "local",
      "install",
      "download",
      "private",
      "data",
      "llm",
    ],
    body: [
      {
        kind: "text",
        text: "Ask needs a model that runs on your own computer. Ollama is a free program that runs such models. Setting it up takes three steps.",
      },
      {
        kind: "steps",
        items: [
          "Install Ollama on this computer from ollama.com/download, and start it.",
          "Get a model that can use tools. Open **Settings** and the **AI assistant** tab. If none is installed, the page shows the command to run, which starts with ollama pull and a model name. Run it in a terminal.",
          "Back on the **AI assistant** tab click **Refresh**, choose the **Ask model**, and click **Save**.",
        ],
      },
      {
        kind: "text",
        text: "The tab also shows your computer's memory and graphics card, and recommends a model for it. A smaller model answers faster. A bigger one may answer better.",
      },
      { kind: "heading", text: "Other choices on that tab" },
      {
        kind: "list",
        items: [
          "**Statements model**: reads PDF statements, including scans. It is **Same as Ask model** at first. Choose a model that can read images for scanned pages.",
          "**Clarify model**: a small model that tidies unclear questions first. It is off until you choose one.",
          "**Allow the assistant to run read-only SQL**: off at first. When on, the assistant may read the book directly and shows the query.",
          "**Statement OCR**: shows the OCR files used for scanned PDFs, and downloads them.",
        ],
      },
      { kind: "heading", text: "Your questions stay here" },
      {
        kind: "text",
        text: "fin-app only talks to an Ollama on this computer. It refuses any other address and refuses cloud models. The **Ollama endpoint** must therefore be a local address, and the **Local** badge on the Ask page shows this.",
      },
      {
        kind: "note",
        text: "If the tab says Ollama was not detected, start Ollama and click **Refresh**.",
      },
    ],
    related: ["ask", "import-statement-pdf"],
    page: { id: "settings", label: "Settings" },
  },
  {
    id: "proposals",
    title: "Proposals",
    section: "Ask",
    summary: "Review changes Ask suggests before they apply.",
    keywords: ["proposal", "change", "approve", "undo", "accept", "reject", "commit", "delete"],
    body: [
      {
        kind: "text",
        text: "When you ask the assistant to fix something, such as the category of many transactions, it does not change your book. It proposes the change as a set of items. You decide what happens.",
      },
      {
        kind: "steps",
        items: [
          "In the chat, a card shows the proposal. Click **Review**, or open **Proposals**.",
          "Proposals lists every set as a row with its status (Staged, Committed, Undone or Rejected), its number of changes and its dates. Use **Show** to list one status, and click a column heading to sort.",
          "Click a row to open it below the table. For a staged set, click **Accept** or **Reject** on each item, or use **Accept all** and **Reject all**.",
          "Click **Commit accepted** to apply the accepted items. **Reject set** throws the whole set away after you confirm.",
        ],
      },
      {
        kind: "text",
        text: "Open a committed set and click **Undo** to restore the earlier values. Proposals can cover categories, payees, memos, reconcile marks and tax lines.",
      },
      { kind: "heading", text: "Delete old proposals" },
      {
        kind: "text",
        text: "Tick the sets you no longer need and click **Delete Selected**, or click **Delete** on the open set. Changes already applied stay in your books, but a deleted committed set can no longer be undone. A deleted staged set is thrown away without being applied.",
      },
      {
        kind: "list",
        items: [
          "An item marked **changed since it was proposed** is out of date, because the book moved on. It is refused so nothing is overwritten by mistake.",
          "On reconciled transactions only the category, payee and memo can change. The date and amount stay locked.",
        ],
      },
    ],
    related: ["ask"],
    page: { id: "proposals", label: "Proposals" },
  },
];
