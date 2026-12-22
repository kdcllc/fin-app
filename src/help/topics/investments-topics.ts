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
      "live prices",
      "quotes",
      "tiingo",
      "gold",
      "stale",
      "retirement",
      "401k",
      "ira",
      "roth",
      "hsa",
      "contribution limit",
      "rollover",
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
      { kind: "heading", text: "Live prices" },
      {
        kind: "text",
        text: "Live prices are off until you turn them on. When they are on, fin-app gets each weekday's closing price for stocks, ETFs and mutual funds from Yahoo Finance after 8 PM Eastern, with CNBC as the backup and Tiingo only if you add its key. Gold, silver, platinum and palladium get spot prices from goldprice.dev, at most every 15 minutes, with Yahoo Finance futures as the backup (a futures price can differ slightly from the spot price). No keys are needed. The sources are free, unofficial public quote services that can change or stop working; a price you type always works and always wins.",
      },
      {
        kind: "steps",
        items: [
          "Open **Settings**, find the **Investments** card and, under **Live prices**, tick **Get live prices on this computer**. The card shows this once you have a brokerage account.",
          "Nothing to sign up for: the default sources need no key. If you like, type a Tiingo key (used after Yahoo Finance and CNBC) or a goldprice.dev key (raises the free limit) in its box and click **Save key**.",
          "Open **Securities and prices** and click a security. Set **Live price** to the service and check the **Quote symbol** (the ticker, or XAU, XAG, XPT or XPD for a metal), then click **Save changes**. New securities start with the usual service for their kind while live prices are on for this computer, and Off otherwise.",
          "Open **Portfolio**. Prices refresh when the page opens and every 15 minutes while it stays open. Click **Refresh prices** to ask now; a line on the page says what was updated.",
        ],
      },
      {
        kind: "list",
        items: [
          "Only the ticker or metal symbol leaves your computer. Keys stay in this computer's password store and are never shown again.",
          "Each computer has its own switch and its own keys. A book opened read-only never fetches prices; only the computer editing a shared book does.",
          "fin-app stays inside each service's free limits and pauses that service when a limit is reached. **Settings** shows how much of each limit is used.",
          "A symbol a service doesn't know is tried again after the next close, or the next day for a metal.",
          "A price you enter yourself always wins over a live price for the same date.",
          "**Stale** next to a price means it is out of date: a stock or fund price is older than the close before the latest one, or a metal price was last fetched more than an hour ago. The last known price is still used.",
        ],
      },
      { kind: "heading", text: "Retirement accounts" },
      {
        kind: "text",
        text: "A retirement account is an investment account with a plan type: 401(k), 403(b), 457(b), Roth 401(k), Traditional IRA, Roth IRA, SEP IRA, SIMPLE IRA or HSA. An account of kind HSA counts too. Open **Retirement** under **Investments** in the menu to see them, with their contributions, limits and withdrawals. Contributions and withdrawals are normal transactions that you mark with a tax year or a type, so they still show in the register.",
      },
      {
        kind: "steps",
        items: [
          "On **Retirement**, click **Add retirement account** (or add one under **Settings**), then pick its **Retirement type**.",
          "To record a contribution, click **Record contribution**. Pick the **Account** and the **Kind**: **Paycheck deferral**, **Personal contribution** or **Employer contribution**. Enter the date, the amount and **From account**, and check the **Tax year**.",
          "An employer contribution is income to the account. Leave **From account** blank and it comes from the **Employer Contributions** income account.",
          "A paycheck is usually a split transaction in the register: income in, your bank account and the retirement account's Cash out. Enter it there, then find it under **Not marked yet** on **Retirement** and click **Mark as contribution**.",
          "To take money out, click **Record withdrawal**. Pick the **Type** (**Qualified withdrawal**, **Early withdrawal** or **Required minimum distribution**), the **Gross amount** and **To account**. If tax was withheld, enter **Tax withheld** and **Withheld amount goes to**. A withdrawal already in the register can be marked with **Mark as withdrawal**.",
          "To move money between two retirement accounts, click **Rollover**. Choose **Move**: **Cash** or **Shares**. Shares keep their open date and cost, so nothing is sold.",
        ],
      },
      {
        kind: "list",
        items: [
          "The **Tax year** of a paycheck deferral is the year of its date. A personal or employer contribution can count for its own year or the year before; until the April deadline (April 15, or the next Monday), the year before is offered first. After the deadline fin-app shows a warning, but keeps what you entered.",
          "A rollover is not income and is not a contribution or a withdrawal for limits. It shows as **Rollover in** and **Rollover out** and is never counted.",
          "**Contributions for** the year lists each limit with what you put in, what is left and a bar. Limits come from **Settings → Retirement**, which is filled with IRS figures for 2025-2027. For a later year, check irs.gov and add or edit the values there.",
          "The catch-up amounts apply from the **Birth year** you set in **Settings → Retirement** (age 50, or 55 for an HSA), and the HSA limit follows **HSA coverage** (**Self-only** or **Family**) for that year. There is one person per book.",
          "A limit only warns. Going over, or past the deadline, never stops you from saving: the entry is kept and marked **Over limit**.",
          "**By tax treatment** adds up your accounts as **Taxable**, **Tax-deferred** and **Tax-free**. Enter an **Assumed tax rate (%)** in **Settings → Retirement** to see **Estimate: value after tax**, which takes that rate off the tax-deferred money only. It is an estimate at the rate you chose.",
        ],
      },
      {
        kind: "note",
        text: "fin-app keeps records; it does not give tax advice. The limits are public figures you can edit; check them against the IRS before you rely on them.",
      },
      { kind: "heading", text: "Not in this release" },
      {
        kind: "list",
        items: [
          "Required minimum distribution amounts and Roth conversions.",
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
