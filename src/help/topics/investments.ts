import type { HelpTopic } from "../types";

export const INVESTMENTS_TOPICS: readonly HelpTopic[] = [
  {
    id: "investments",
    title: "Investments",
    section: "Books",
    summary: "Track a brokerage account: securities, prices, trades, lots, cost basis and gains.",
    keywords: [
      "investments",
      "brokerage",
      "portfolio",
      "stocks",
      "shares",
      "securities",
      "buy",
      "sell",
      "dividend",
      "split",
      "lots",
      "cost basis",
      "capital gains",
      "fifo",
    ],
    body: [
      {
        kind: "text",
        text: "Investments keeps your brokerage accounts in the same book as everything else. Each account holds cash and one holding per security. Every trade is a normal transaction, so it shows in the register too.",
      },
      { kind: "heading", text: "Set up a brokerage account" },
      {
        kind: "steps",
        items: [
          "Open **Settings** and find the **Investments** card.",
          "Click **Add brokerage account**. Give it a name, pick its kind and, if you like, the institution.",
          "Click **Save**. The **Portfolio** and **Securities and prices** pages now show under **Investments** in the menu.",
        ],
      },
      { kind: "heading", text: "Add securities and prices" },
      {
        kind: "steps",
        items: [
          "Open **Securities and prices**. Under **Add a security**, pick its kind, type its symbol and name, and add it.",
          "Click a security to see it. Under **Enter a price**, type a date and the price per share.",
          "The Portfolio values each holding at its latest price on or before today. A holding with no price shows **No price** instead of a value.",
        ],
      },
      { kind: "heading", text: "Record trades" },
      {
        kind: "list",
        items: [
          "**Buy** and **Sell** are on the Portfolio page. Enter the shares, the price per share and any fee.",
          "You can also record a dividend, interest, a reinvested dividend, a capital gain distribution, a return of capital, a split, a fee, and a transfer in kind to another brokerage.",
          "Click a holding to see its open lots and its transactions. Edit or delete a transaction there; lots and gains are worked out again.",
        ],
      },
      { kind: "heading", text: "Lots and cost basis" },
      {
        kind: "text",
        text: "Each buy opens a lot with its date, its shares and its cost, fee included. A reinvested dividend opens a lot too. A split changes the shares in each lot but not the cost.",
      },
      {
        kind: "list",
        items: [
          "By default a sale takes the oldest lots first (FIFO).",
          "In the **Sell** dialog, pick **Choose lots** to say how many shares come from each lot.",
          "Mutual funds can use average cost instead. When the account is set to it, the Sell dialog shows **Average cost**, and each sale uses the average cost of all your shares.",
          "A sale is long term when it is after the one-year anniversary of the lot's date. Otherwise it is short term. Short and long term gains go to their own income categories.",
        ],
      },
      { kind: "heading", text: "Not in this release" },
      {
        kind: "list",
        items: [
          "Live prices. You type prices yourself for now.",
          "Retirement views, such as contributions and required withdrawals.",
          "Details for precious metals, such as weight and purity.",
          "Importing trades from your brokerage.",
          "Investment reports.",
        ],
      },
      {
        kind: "note",
        text: "Gains in the app are for your own records. They are not tax advice; check your brokerage's tax forms.",
      },
    ],
    related: ["register", "reports", "accounts-and-categories"],
    page: { id: "settings", label: "Settings" },
  },
];
