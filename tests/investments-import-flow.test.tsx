// @vitest-environment jsdom
/**
 * Investments import, end to end through the Import page (goal investments-import, task 05):
 * detection, the review screen, commit and the Portfolio page. Files and books are invented
 * (FAKE ids, made-up names and amounts); file reads, the GnuCash reader and the dialog are mocked.
 */
import BetterSqlite3 from "better-sqlite3";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBrokerageAccount,
  holdings,
  type GnucashBook,
  type GnucashBookAccount,
  type GnucashBookSplit,
  type GnucashBookTransaction,
  type ImportFileSniff,
} from "../src/core";
import { sniffImportFile } from "../src/import-sniff";
import { investmentsImporter } from "../src/modules/investments/importer";
import { PortfolioPage } from "../src/modules/investments/PortfolioPage";
import { openTestDb, type TestDb } from "./support/test-db";

const h = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
  book: { current: null as unknown },
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return { get: async () => undefined, set: async () => undefined, save: async () => undefined };
  }),
}));
vi.mock("../src/statement-file", () => ({
  readStatementFile: vi.fn(async (path: string) => {
    const bytes = h.files.get(path);
    if (bytes === undefined) throw new Error(`no such sample file: ${path}`);
    return bytes;
  }),
}));
vi.mock("../src/quickbooks-files", () => ({
  readQuickbooksFile: vi.fn(() => Promise.reject(new Error("not a QuickBooks sample"))),
}));
vi.mock("../src/gnucash-book", () => ({
  gnucashReadBook: vi.fn(async () => h.book.current),
}));
vi.mock("../src/pages/StatementsPage", () => ({
  StatementsPage: ({ embedded }: { embedded: { paths: string[] } }) => (
    <section aria-label="Statement importer">{`statement importer reads ${embedded.paths.join(", ")}`}</section>
  ),
}));
vi.mock("../src/pages/statements/StatementImportHistory", () => ({
  StatementImportHistory: () => null,
}));

import { ImportHubPage } from "../src/pages/import-hub/ImportHubPage";

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures");
const FIXTURE = resolve(FIXTURES, "gnucash/investments-book.sql");

/** Mirrors `read_book_sqlite` for the fields the investment import uses. */
function readFixtureBook(): GnucashBook {
  const db = new BetterSqlite3(":memory:");
  db.exec(readFileSync(FIXTURE, "utf8"));
  const rows = db
    .prepare(
      `SELECT a.guid, a.name, a.account_type, a.parent_guid, COALESCE(a.placeholder, 0) AS placeholder,
              COALESCE(a.hidden, 0) AS hidden, COALESCE(a.description, '') AS description,
              COALESCE(c.namespace, '') AS ns, COALESCE(c.mnemonic, '') AS mnemonic,
              COALESCE(a.commodity_scu, 0) AS scu, c.cusip AS cusip, COALESCE(c.fullname, '') AS fullname
       FROM accounts a LEFT JOIN commodities c ON c.guid = a.commodity_guid
       WHERE a.name <> 'Template Root'`,
    )
    .all() as Record<string, string | number | null>[];
  const nameOf = new Map(rows.map((r) => [r.guid as string, r.name as string]));
  const parentOf = new Map(rows.map((r) => [r.guid as string, r.parent_guid as string | null]));
  const typeOf = new Map(rows.map((r) => [r.guid as string, r.account_type as string]));
  const pathOf = (guid: string): string => {
    const parts: string[] = [];
    let cur: string | null = guid;
    while (cur !== null && nameOf.has(cur) && typeOf.get(cur) !== "ROOT") {
      parts.push(nameOf.get(cur) as string);
      cur = parentOf.get(cur) ?? null;
    }
    return parts.reverse().join(":");
  };
  const accounts: GnucashBookAccount[] = rows.map((r) => {
    const currency = r.ns === "CURRENCY";
    return {
      guid: r.guid as string,
      name: r.name as string,
      account_type: r.account_type as string,
      parent_guid: r.parent_guid as string | null,
      placeholder: r.placeholder === 1,
      hidden: r.hidden === 1,
      description: r.description as string,
      commodity_namespace: r.ns as string,
      commodity_mnemonic: r.mnemonic as string,
      commodity_fraction: r.scu as number,
      full_path: pathOf(r.guid as string),
      commodity_cusip: currency ? null : (r.cusip as string | null),
      commodity_fullname: currency ? "" : (r.fullname as string),
    };
  });
  const txnRows = db
    .prepare(
      `SELECT t.guid, substr(t.post_date, 1, 10) AS d, t.num, t.description, c.mnemonic AS cur
       FROM transactions t JOIN commodities c ON c.guid = t.currency_guid ORDER BY d, t.guid`,
    )
    .all() as { guid: string; d: string; num: string; description: string; cur: string }[];
  const splitStmt = db.prepare(
    `SELECT guid, account_guid, memo, action, reconcile_state, value_num, value_denom,
            quantity_num, quantity_denom FROM splits WHERE tx_guid = ? ORDER BY guid`,
  );
  const transactions: GnucashBookTransaction[] = txnRows.map((t) => ({
    txn_guid: t.guid,
    post_date: t.d,
    num: t.num,
    description: t.description,
    currency_mnemonic: t.cur,
    splits: (
      splitStmt.all(t.guid) as {
        guid: string;
        account_guid: string;
        memo: string;
        action: string;
        reconcile_state: string;
        value_num: number;
        value_denom: number;
        quantity_num: number;
        quantity_denom: number;
      }[]
    ).map<GnucashBookSplit>((s) => ({
      split_guid: s.guid,
      account_guid: s.account_guid,
      memo: s.memo,
      action: s.action,
      value_cents: (s.value_num * 100) / s.value_denom,
      reconcile_state: s.reconcile_state,
      quantity_num: s.quantity_num,
      quantity_denom: s.quantity_denom,
    })),
  }));
  const prices = (
    db
      .prepare(
        `SELECT c.mnemonic AS commodity, cur.mnemonic AS currency, substr(p.date, 1, 10) AS date,
                p.value_num, p.value_denom, COALESCE(p.source, '') AS source
         FROM prices p JOIN commodities c ON c.guid = p.commodity_guid
         JOIN commodities cur ON cur.guid = p.currency_guid ORDER BY p.date, c.mnemonic`,
      )
      .all() as {
      commodity: string;
      currency: string;
      date: string;
      value_num: number;
      value_denom: number;
      source: string;
    }[]
  ).map((p) => ({ ...p }));
  db.close();
  return {
    format: "sqlite",
    root_guid: "a0000000000000000000000000000000",
    accounts,
    transactions,
    skipped: [],
    counts: {
      accounts: accounts.length,
      transactions: transactions.length,
      prices: prices.length,
      scheduled_transactions: 0,
      budgets: 0,
    },
    prices,
  };
}
// ---------------------------------------------------------------------------
// Invented sample files
// ---------------------------------------------------------------------------

const OFX_HEAD =
  "OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\nSECURITY:NONE\nENCODING:USASCII\nCHARSET:1252\nCOMPRESSION:NONE\nOLDFILEUID:NONE\nNEWFILEUID:NONE\n\n";

function ofxBuy(fitid: string, date: string, units: number, total: string, cusip = "FAKE00001") {
  return `<BUYSTOCK><INVBUY><INVTRAN><FITID>${fitid}<DTTRADE>${date}<DTSETTLE>${date}</INVTRAN>
<SECID><UNIQUEID>${cusip}<UNIQUEIDTYPE>CUSIP</SECID><UNITS>${units}<UNITPRICE>25.50<COMMISSION>0.00<TOTAL>${total}
<SUBACCTSEC>CASH<SUBACCTFUND>CASH</INVBUY><BUYTYPE>BUY</BUYSTOCK>`;
}
function ofxSell(fitid: string, date: string, units: number, total: string, cusip: string) {
  return `<SELLMF><INVSELL><INVTRAN><FITID>${fitid}<DTTRADE>${date}<DTSETTLE>${date}</INVTRAN>
<SECID><UNIQUEID>${cusip}<UNIQUEIDTYPE>CUSIP</SECID><UNITS>-${units}<UNITPRICE>20.00<COMMISSION>0.00<TOTAL>${total}
<SUBACCTSEC>CASH<SUBACCTFUND>CASH</INVSELL><SELLTYPE>SELL</SELLMF>`;
}
function ofxDividend(fitid: string, date: string, total: string) {
  return `<INCOME><INVTRAN><FITID>${fitid}<DTTRADE>${date}<DTSETTLE>${date}</INVTRAN>
<SECID><UNIQUEID>FAKE00001<UNIQUEIDTYPE>CUSIP</SECID><INCOMETYPE>DIV<TOTAL>${total}</INCOME>`;
}
function ofxFile(trans: string[], acct = "ACCT00001"): string {
  return `${OFX_HEAD}<OFX><SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS><DTSERVER>20240201<LANGUAGE>ENG</SONRS></SIGNONMSGSRSV1>
<INVSTMTMSGSRSV1><INVSTMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS>
<INVSTMTRS><DTASOF>20240131<CURDEF>USD<INVACCTFROM><BROKERID>fake.example<ACCTID>${acct}</INVACCTFROM>
<INVTRANLIST><DTSTART>20240101<DTEND>20240131${trans.join("\n")}</INVTRANLIST></INVSTMTRS></INVSTMTTRNRS></INVSTMTMSGSRSV1>
<SECLISTMSGSRSV1><SECLIST><STOCKINFO><SECINFO><SECID><UNIQUEID>FAKE00001<UNIQUEIDTYPE>CUSIP</SECID>
<SECNAME>Invented Widgets Inc<TICKER>IWID</SECINFO></STOCKINFO>
<MFINFO><SECINFO><SECID><UNIQUEID>FAKE00002<UNIQUEIDTYPE>CUSIP</SECID><SECNAME>Invented Growth Fund<TICKER>IGRFX</SECINFO></MFINFO>
</SECLIST></SECLISTMSGSRSV1></OFX>`;
}

const OFX_TWO_ROWS = ofxFile([
  ofxBuy("B1", "20240102", 10, "-260.00"),
  ofxDividend("D1", "20240104", "12.34"),
]);

const CSV_HEADER = "Trade Date,Action,Symbol,CUSIP,Description,Quantity,Price,Fees,Amount";
const CSV_FIRST = [
  CSV_HEADER,
  "2024-03-01,YOU BOUGHT,IWID,FAKE00001,Invented Widgets Inc,10,25.50,0,-255.00",
  "2024-03-05,YOU BOUGHT,IWID,FAKE00001,Invented Widgets Inc,2,26.00,0,-52.00",
].join("\n");
const CSV_LATER = [
  CSV_HEADER,
  "2024-03-05,YOU BOUGHT,IWID,FAKE00001,Invented Widgets Inc,2,26.00,0,-52.00",
  "2024-03-25,YOU BOUGHT,IWID,FAKE00001,Invented Widgets Inc,3,27.00,0,-81.00",
].join("\n");

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let t: TestDb;

function put(path: string, text: string) {
  h.files.set(path, new TextEncoder().encode(text));
}

function sniff(path: string): Promise<ImportFileSniff> {
  return sniffImportFile(path, {
    readBytes: async (p) => {
      const bytes = h.files.get(p);
      if (bytes === undefined) throw new Error("missing");
      return bytes;
    },
    readQuickbooks: () => Promise.reject(new Error("not a QuickBooks sample")),
  });
}

beforeEach(() => {
  t = openTestDb({ newBook: true, modules: ["investments"] });
  h.files.clear();
  h.book.current = null;
});
afterEach(() => {
  cleanup();
  t.close();
});

async function openHub(
  path: string,
  extra: Partial<React.ComponentProps<typeof ImportHubPage>> = {},
) {
  const onOpenPage = vi.fn();
  render(
    <ImportHubPage
      repos={t.repos}
      db={t.db}
      pickPaths={async () => [path]}
      sniff={sniff}
      onOpenPage={onOpenPage}
      moduleImporters={[investmentsImporter]}
      {...extra}
    />,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Choose file" }));
  return { user, onOpenPage };
}

async function chooseAccount(user: ReturnType<typeof userEvent.setup>, name: string) {
  const select = await screen.findByLabelText("Brokerage account");
  await user.selectOptions(select, name);
}

const importButton = () => screen.getByRole("button", { name: "Import" }) as HTMLButtonElement;

async function importAndFinish(user: ReturnType<typeof userEvent.setup>) {
  await waitFor(() => expect(importButton().disabled).toBe(false));
  await user.click(importButton());
  await screen.findByText("Investments imported");
}

async function lotCount(): Promise<number> {
  const rows = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM lots");
  return rows[0].n;
}

// ---------------------------------------------------------------------------
// Flows
// ---------------------------------------------------------------------------

describe("investments import flows", () => {
  it("(a) OFX: detect, review, import; holdings and lots appear; a re-import is all duplicates", async () => {
    put("/samples/statement.ofx", OFX_TWO_ROWS);
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });

    const first = await openHub("/samples/statement.ofx");
    expect(await screen.findByText(/Investments · OFX · statement\.ofx/)).toBeTruthy();
    expect(importButton().disabled).toBe(true);
    await chooseAccount(first.user, "Sample Brokerage");
    expect(await screen.findByDisplayValue("Invented Widgets Inc")).toBeTruthy();
    expect(screen.getByText("New, created when you import")).toBeTruthy();
    await importAndFinish(first.user);

    const held = await holdings(t.repos, { asOf: "2030-01-01" });
    expect(held).toHaveLength(1);
    expect(held[0].commodity.symbol).toBe("IWID");
    expect(held[0].quantity).toBe(10_000_000);
    expect(await lotCount()).toBe(1);

    cleanup();
    render(
      <PortfolioPage
        repos={t.repos}
        onOpenPage={vi.fn()}
        params={null}
        onModuleChanged={vi.fn()}
      />,
    );
    expect((await screen.findAllByText(/Invented Widgets Inc|IWID/)).length).toBeGreaterThan(0);
    cleanup();

    const again = await openHub("/samples/statement.ofx");
    await chooseAccount(again.user, "Sample Brokerage");
    await waitFor(() => expect(screen.getAllByText("Already in your book").length).toBe(2));
    expect(importButton().disabled).toBe(true);
    expect(screen.getByText("There is nothing new to import.")).toBeTruthy();
    expect(await lotCount()).toBe(1);
  });

  it("(b) CSV: map, save the mapping, import; an overlapping file adds only new rows and offers the saved mapping", async () => {
    put("/samples/first.csv", CSV_FIRST);
    put("/samples/later.csv", CSV_LATER);
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });

    const first = await openHub("/samples/first.csv");
    expect(await screen.findByText(/Investments · CSV · first\.csv/)).toBeTruthy();
    await chooseAccount(first.user, "Sample Brokerage");
    expect(await screen.findByText("Column mapping")).toBeTruthy();
    await first.user.click(screen.getByRole("button", { name: "Save mapping" }));
    expect(await screen.findByText("Mapping saved for this file layout.")).toBeTruthy();
    await importAndFinish(first.user);
    expect(await lotCount()).toBe(2);
    cleanup();

    const later = await openHub("/samples/later.csv");
    expect(
      await screen.findByText("Using the column mapping you saved for this file layout."),
    ).toBeTruthy();
    await chooseAccount(later.user, "Sample Brokerage");
    await waitFor(() => expect(screen.getAllByText("Already in your book").length).toBe(1));
    expect(screen.getAllByText("Ready").length).toBe(1);
    await importAndFinish(later.user);
    expect(await lotCount()).toBe(3);
  });

  it("(c) a sell with no earlier buy blocks Import until it is resolved; a second account of the file is mapped and imported on its own", async () => {
    const text = ofxFile([
      ofxBuy("B1", "20240102", 10, "-260.00"),
      ofxSell("S1", "20240103", 4, "90.00", "FAKE00002"),
    ]);
    put(
      "/samples/sell.ofx",
      text.replace(
        "</INVSTMTTRNRS>",
        `</INVSTMTTRNRS><INVSTMTTRNRS><TRNUID>2<STATUS><CODE>0<SEVERITY>INFO</STATUS><INVSTMTRS><DTASOF>20240131<CURDEF>USD<INVACCTFROM><BROKERID>fake.example<ACCTID>ACCT00002</INVACCTFROM><INVTRANLIST><DTSTART>20240101<DTEND>20240131${ofxBuy("B9", "20240105", 1, "-26.00")}</INVTRANLIST></INVSTMTRS></INVSTMTTRNRS>`,
      ),
    );
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    await createBrokerageAccount(t.repos, { name: "Second Brokerage", kind: "brokerage" });

    const { user } = await openHub("/samples/sell.ofx");
    const which = await screen.findByLabelText("Account in this file");
    expect([...(which as HTMLSelectElement).options].map((o) => o.textContent)).toEqual([
      "Account ending 0001",
      "Account ending 0002",
    ]);
    await chooseAccount(user, "Sample Brokerage");
    expect(await screen.findByText("Cost basis unknown")).toBeTruthy();
    expect(importButton().disabled).toBe(true);
    expect(screen.getByText("Settle the lines with an unknown cost basis first.")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Use this opening position" }));
    expect(screen.getByRole("alert").textContent).toContain("number of shares");

    await user.type(screen.getByLabelText("Shares you held"), "5");
    await user.type(screen.getByLabelText("Total cost (dollars)"), "100.00");
    await user.click(screen.getByRole("button", { name: "Use this opening position" }));
    expect(screen.getByText(/opening position of 5 shares/)).toBeTruthy();

    // No tick is needed: the other account is its own file, not folded into this one.
    expect(screen.queryByText("More than one account in this file")).toBeNull();
    await importAndFinish(user);
    expect((await holdings(t.repos, { asOf: "2030-01-01" })).length).toBeGreaterThan(0);
    const before = await lotCount();

    await user.click(screen.getByRole("button", { name: "Import the next account" }));
    const second = await screen.findByLabelText("Account in this file");
    expect((second as HTMLSelectElement).value).toBe("1");
    // Each account has its own brokerage choice: the second starts empty.
    expect((screen.getByLabelText("Brokerage account") as HTMLSelectElement).value).toBe("");
    await chooseAccount(user, "Second Brokerage");
    await importAndFinish(user);
    expect(screen.queryByRole("button", { name: "Import the next account" })).toBeNull();
    expect(await lotCount()).toBe(before + 1);
  });

  it("(c) skipping the basis-unknown line also unblocks Import and writes nothing for it", async () => {
    put(
      "/samples/sell.ofx",
      ofxFile([
        ofxBuy("B1", "20240102", 10, "-260.00"),
        ofxSell("S1", "20240103", 4, "90.00", "FAKE00002"),
      ]),
    );
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    const { user } = await openHub("/samples/sell.ofx");
    await chooseAccount(user, "Sample Brokerage");
    await screen.findByText("Cost basis unknown");
    expect(importButton().disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Skip this line" }));
    await importAndFinish(user);
    expect(screen.getByText(/1 skipped by you/)).toBeTruthy();
    expect(await lotCount()).toBe(1);
  });

  it("(d) with the module not installed, the same OFX goes to the statement importer", async () => {
    put("/samples/statement.ofx", OFX_TWO_ROWS);
    const plain = openTestDb({ newBook: true });
    try {
      render(
        <ImportHubPage
          repos={plain.repos}
          db={plain.db}
          pickPaths={async () => ["/samples/statement.ofx"]}
          sniff={sniff}
        />,
      );
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Choose file" }));
      expect(await screen.findByLabelText("Statement importer")).toBeTruthy();
      expect(screen.queryByText("Import investments")).toBeNull();
    } finally {
      cleanup();
      plain.close();
    }
  });

  it("(d) with the module installed in the book, the hub finds the importer itself", async () => {
    put("/samples/statement.ofx", OFX_TWO_ROWS);
    // A book that already holds a brokerage counts the module as installed.
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    render(
      <ImportHubPage
        repos={t.repos}
        db={t.db}
        pickPaths={async () => ["/samples/statement.ofx"]}
        sniff={sniff}
      />,
    );
    const user = userEvent.setup();
    // Let the hub learn which modules are installed in this book.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    await user.click(screen.getByRole("button", { name: "Choose file" }));
    expect(await screen.findByText("Import investments")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Not right?" }));
    await user.click(await screen.findByRole("menuitem", { name: "Bank statement" }));
    expect(await screen.findByLabelText("Statement importer")).toBeTruthy();
  });

  it("(e) an OFX, then a CSV with an overlapping trade: the CSV's copy is already in the book", async () => {
    put("/samples/statement.ofx", ofxFile([ofxBuy("B1", "20240301", 10, "-255.00")]));
    put(
      "/samples/overlap.csv",
      [
        CSV_HEADER,
        "2024-03-01,YOU BOUGHT,IWID,FAKE00001,Invented Widgets Inc,10,25.50,0,-255.00",
        "2024-03-25,YOU BOUGHT,IWID,FAKE00001,Invented Widgets Inc,3,27.00,0,-81.00",
      ].join("\n"),
    );
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    const one = await openHub("/samples/statement.ofx");
    await chooseAccount(one.user, "Sample Brokerage");
    await importAndFinish(one.user);
    cleanup();

    const two = await openHub("/samples/overlap.csv");
    await chooseAccount(two.user, "Sample Brokerage");
    await waitFor(() => expect(screen.getAllByText("Already in your book").length).toBe(1));
    expect(screen.getAllByText("Ready").length).toBe(1);
    await importAndFinish(two.user);
    expect(await lotCount()).toBe(2);
  });

  it("(g) a cash line with no resolved account blocks Import until an account is chosen under Accounts for cash", async () => {
    put(
      "/samples/cash.ofx",
      ofxFile([
        `<INVBANKTRAN><STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20240110<TRNAMT>50.00<FITID>C1<NAME>Invented deposit</STMTTRN><SUBACCTFUND>CASH</INVBANKTRAN>`,
      ]),
    );
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    const asset = (await t.repos.ledger.listAccounts()).find(
      (a) => a.system_role === "root_asset",
    )!;
    await t.repos.ledger.insertAccount({ name: "Checking", type: "ASSET", parent_id: asset.id });

    const { user } = await openHub("/samples/cash.ofx");
    await chooseAccount(user, "Sample Brokerage");
    expect(await screen.findByText("Accounts for cash")).toBeTruthy();
    expect(importButton().disabled).toBe(true);
    expect(screen.getByText("Choose an account for every line that needs one.")).toBeTruthy();

    const picker = screen.getByLabelText(/^Cash moves to\/from/);
    await user.selectOptions(picker, within(picker).getByRole("option", { name: /Checking/ }));
    await waitFor(() => expect(importButton().disabled).toBe(false));
    expect(screen.queryByText("Choose an account for every line that needs one.")).toBeNull();
    // The line's chip and the summary follow the pick.
    expect(screen.getByText("Account set")).toBeTruthy();
    expect(screen.queryByText("Needs account")).toBeNull();
    expect(screen.getByText(/1 ready/)).toBeTruthy();
    expect(screen.getByText(/0 need an account/)).toBeTruthy();
  });

  it("the Portfolio shows a loading state until the brokerages arrive", async () => {
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    render(
      <PortfolioPage
        repos={t.repos}
        onOpenPage={vi.fn()}
        params={null}
        onModuleChanged={vi.fn()}
      />,
    );
    expect(screen.getByText("Loading the portfolio…")).toBeTruthy();
    expect((await screen.findAllByText("Sample Brokerage")).length).toBeGreaterThan(0);
    expect(screen.queryByText("Loading the portfolio…")).toBeNull();
  });

  it("(i) once the import is done the review settles: no render loop (Maximum update depth) and the history reloads a bounded number of times", async () => {
    put("/samples/statement.ofx", OFX_TWO_ROWS);
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const selects = vi.spyOn(t.db, "select");
    try {
      const { user } = await openHub("/samples/statement.ofx", { moduleImporters: undefined });
      await chooseAccount(user, "Sample Brokerage");
      await screen.findByDisplayValue("Invented Widgets Inc");
      await importAndFinish(user);
      await new Promise((r) => setTimeout(r, 300));
      const loops = errors.mock.calls.filter((c) => String(c[0]).includes("Maximum update depth"));
      expect(loops).toHaveLength(0);
      const historyLoads = selects.mock.calls.filter((c) =>
        String(c[0]).includes("i.format AS format"),
      );
      expect(historyLoads.length).toBeLessThanOrEqual(4);
    } finally {
      errors.mockRestore();
      selects.mockRestore();
    }
  });

  it("(h) a failed commit shows an inline error and leaves transactions and lots unchanged", async () => {
    put("/samples/statement.ofx", OFX_TWO_ROWS);
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    const count = async (table: string) =>
      (await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0].n;
    const txnsBefore = await count("transactions");
    const lotsBefore = await count("lots");

    const { user } = await openHub("/samples/statement.ofx");
    await chooseAccount(user, "Sample Brokerage");
    await waitFor(() => expect(importButton().disabled).toBe(false));
    const spy = vi
      .spyOn(t.repos, "withTransaction")
      .mockRejectedValueOnce(new Error("Invented commit failure"));
    await user.click(importButton());
    expect(await screen.findByText(/Invented commit failure/)).toBeTruthy();
    expect(screen.queryByText("Investments imported")).toBeNull();
    expect(await count("transactions")).toBe(txnsBefore);
    expect(await count("lots")).toBe(lotsBefore);
    spy.mockRestore();
  });

  describe("(f) GnuCash investments", () => {
    it("Not right? -> Investments: parent picked, counter account resolved, then holdings, prices and the transfer are written", async () => {
      h.book.current = readFixtureBook();
      put("/samples/book.gnucash", "SQLite format 3\0invented");
      await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
      const asset = (await t.repos.ledger.listAccounts()).find(
        (a) => a.system_role === "root_asset",
      )!;
      const checking = await t.repos.ledger.insertAccount({
        name: "Checking",
        type: "ASSET",
        parent_id: asset.id,
      });

      const { user } = await openHub("/samples/book.gnucash");
      expect((await screen.findAllByText(/GnuCash book/)).length).toBeGreaterThan(0);
      await user.click(screen.getByRole("button", { name: "Not right?" }));
      await user.click(await screen.findByRole("menuitem", { name: "Investments" }));
      await chooseAccount(user, "Sample Brokerage");

      const picker = (await screen.findByLabelText(
        'Account for "Assets:Checking"',
      )) as HTMLSelectElement;
      expect(picker.value).toBe(String(checking.id));
      await importAndFinish(user);

      const held = await holdings(t.repos, { asOf: "2030-01-01" });
      expect(held.map((p) => p.commodity.symbol).sort()).toEqual(["ACME", "BOLT", "FAKEX"]);
      const prices = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM prices");
      expect(prices[0].n).toBeGreaterThan(0);
      const moves = await t.db.select<{ n: number }>(
        "SELECT COUNT(*) AS n FROM splits WHERE account_id = ?",
        [checking.id],
      );
      expect(moves[0].n).toBe(2);
    });

    it("with two brokerage parents a picker chooses which one is staged", async () => {
      const book = readFixtureBook();
      const brokerage = book.accounts.find((a) => a.name === "Brokerage")!;
      const bolt = book.accounts.find((a) => a.name === "BOLT")!;
      book.accounts.push(
        {
          ...brokerage,
          guid: "a00000000000000000000000000000b1",
          name: "Retirement",
          full_path: "Assets:Retirement",
        },
        {
          ...bolt,
          guid: "a00000000000000000000000000000b2",
          parent_guid: "a00000000000000000000000000000b1",
          full_path: "Assets:Retirement:BOLT",
        },
      );
      h.book.current = book;
      put("/samples/book.gnucash", "SQLite format 3\0invented");
      await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
      const { user } = await openHub("/samples/book.gnucash");
      await user.click(await screen.findByRole("button", { name: "Not right?" }));
      await user.click(await screen.findByRole("menuitem", { name: "Investments" }));
      const parent = (await screen.findByLabelText("GnuCash brokerage")) as HTMLSelectElement;
      expect(
        within(parent)
          .getAllByRole("option")
          .map((o) => o.textContent),
      ).toEqual(["Assets:Brokerage", "Assets:Retirement"]);
      await user.selectOptions(parent, "Assets:Retirement");
      await chooseAccount(user, "Sample Brokerage");
      expect(await screen.findByText("This file has no investment lines.")).toBeTruthy();
    });
  });
});

describe("the investments importer's detection", () => {
  const sniffOf = (name: string, textHead: string | null): ImportFileSniff => ({
    name,
    headBytes: null,
    quickbooksDetected: null,
    textHead,
  });
  const detect = investmentsImporter.detect;

  it("an OFX with an investment statement is primary; a bank OFX is not offered", () => {
    expect(detect(sniffOf("a.ofx", OFX_TWO_ROWS))).toBe("primary");
    expect(detect(sniffOf("a.qfx", OFX_TWO_ROWS))).toBe("primary");
    const bank = `${OFX_HEAD}<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    expect(detect(sniffOf("a.ofx", bank))).toBeNull();
    expect(detect(sniffOf("a.ofx", null))).toBeNull();
  });

  it("a CSV with symbol, quantity and action columns is primary; a bank CSV is not", () => {
    expect(detect(sniffOf("a.csv", CSV_FIRST))).toBe("primary");
    expect(detect(sniffOf("a.csv", "Posted,Details,Amount\n2024-01-02,SHOP,-5.00"))).toBeNull();
    expect(detect(sniffOf("a.csv", "Date,Symbol,Quantity\n2024-01-02,IWID,5"))).toBeNull();
    expect(detect(sniffOf("a.csv", null))).toBeNull();
  });

  it("GnuCash book files are an alternative; other files are not offered", () => {
    for (const name of ["a.gnucash", "a.sqlite", "a.db", "a.sql", "a.xml"]) {
      expect(detect(sniffOf(name, null))).toBe("alternative");
    }
    expect(detect(sniffOf("a.pdf", null))).toBeNull();
    expect(detect(sniffOf("a.xlsx", null))).toBeNull();
  });
});

describe("investments import review (stable-0-58 task 07)", () => {
  const CSV_TWINS = [
    CSV_HEADER,
    "2024-03-01,YOU BOUGHT,IWID,FAKE00001,Invented Widgets Inc,10,25.50,0,-255.00",
    "2024-03-01,YOU BOUGHT,IWID,FAKE00001,Invented Widgets Inc,10,25.50,0,-255.00",
  ].join("\n");

  it("E2: an id-less row identical to an earlier one is flagged, and Keep both imports it as a second transaction", async () => {
    put("/samples/twins.csv", CSV_TWINS);
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    const { user } = await openHub("/samples/twins.csv");
    await chooseAccount(user, "Sample Brokerage");
    const keep = await screen.findByRole("checkbox", { name: /^Keep both: 2024-03-01 Buy/ });
    expect((keep as HTMLInputElement).checked).toBe(false);
    expect(screen.getAllByText("Already in your book").length).toBe(1);

    await user.click(keep);
    expect(screen.getByText("Kept as a second transaction")).toBeTruthy();
    expect(screen.queryByText("Already in your book")).toBeNull();
    await importAndFinish(user);
    expect(await lotCount()).toBe(2);
  });

  it("E2: without Keep both the repeated row stays a flagged duplicate and only one trade is imported", async () => {
    put("/samples/twins.csv", CSV_TWINS);
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    const { user } = await openHub("/samples/twins.csv");
    await chooseAccount(user, "Sample Brokerage");
    await screen.findByRole("checkbox", { name: /^Keep both/ });
    await importAndFinish(user);
    expect(await lotCount()).toBe(1);
  });

  it("E9 + E12: the saved mapping keeps Amount excludes fees, and an unreadable saved mapping is named and ignored", async () => {
    put("/samples/first.csv", CSV_FIRST);
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    const { investmentCsvHeaderSignature, saveInvestmentCsvMapping } = await import("../src/core");
    const signature = investmentCsvHeaderSignature(CSV_HEADER.split(","));
    // Not a mapping at all: stored JSON that cannot be read.
    await saveInvestmentCsvMapping(t.repos, signature, {
      columns: "broken",
    } as unknown as Parameters<typeof saveInvestmentCsvMapping>[2]);

    const { user } = await openHub("/samples/first.csv");
    expect(
      await screen.findByText(/The saved column mapping for this layout could not be read/),
    ).toBeTruthy();
    expect(
      screen.queryByText("Using the column mapping you saved for this file layout."),
    ).toBeNull();
    const box = await screen.findByRole("checkbox", { name: "Amount excludes fees" });
    expect((box as HTMLInputElement).checked).toBe(false);
    await user.click(box);
    await user.click(screen.getByRole("button", { name: "Save mapping" }));
    expect(await screen.findByText("Mapping saved for this file layout.")).toBeTruthy();
    cleanup();

    await openHub("/samples/first.csv");
    expect(
      await screen.findByText("Using the column mapping you saved for this file layout."),
    ).toBeTruthy();
    expect(screen.queryByText(/could not be read/)).toBeNull();
    expect(
      ((await screen.findByRole("checkbox", { name: "Amount excludes fees" })) as HTMLInputElement)
        .checked,
    ).toBe(true);
  });

  it("E18: while the commit runs the review inputs and Choose another file are locked", async () => {
    put("/samples/statement.ofx", OFX_TWO_ROWS);
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    const { user } = await openHub("/samples/statement.ofx");
    await chooseAccount(user, "Sample Brokerage");
    await waitFor(() => expect(importButton().disabled).toBe(false));
    const select = screen.getByLabelText("Brokerage account");
    expect(select.matches(":disabled")).toBe(false);

    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = t.repos.withTransaction.bind(t.repos);
    const spy = vi.spyOn(t.repos, "withTransaction").mockImplementation(async (work) => {
      await gate;
      return original(work);
    });
    await user.click(importButton());
    await waitFor(() => expect(select.matches(":disabled")).toBe(true));
    expect(importButton().matches(":disabled")).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Choose another file" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    const nameInput = screen.getByLabelText(/^Name of /);
    expect(nameInput.matches(":disabled")).toBe(true);

    release();
    await screen.findByText("Investments imported");
    spy.mockRestore();
  });

  it("E19: a new security's name cannot be emptied: inline error, and Import stays off until it has one", async () => {
    put("/samples/statement.ofx", OFX_TWO_ROWS);
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    const { user } = await openHub("/samples/statement.ofx");
    await chooseAccount(user, "Sample Brokerage");
    await waitFor(() => expect(importButton().disabled).toBe(false));
    const name = screen.getByLabelText(/^Name of IWID/) as HTMLInputElement;
    await user.clear(name);
    expect((await screen.findByText("A new security needs a name.")).getAttribute("role")).toBe(
      "alert",
    );
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(importButton().disabled).toBe(true);
    expect(screen.getByText("Give every new security a name.")).toBeTruthy();
    await user.type(name, "Renamed Widgets");
    expect(screen.queryByText("A new security needs a name.")).toBeNull();
    await waitFor(() => expect(importButton().disabled).toBe(false));
  });

  it("E19: two identical not-imported entries get their own rows and no duplicate-key warning", async () => {
    const twin = "<STOCKINFO><SECINFO><SECNAME>No Id Inc<TICKER>NOID</SECINFO></STOCKINFO>";
    put("/samples/twin-unparsed.ofx", OFX_TWO_ROWS.replace("<SECLIST>", `<SECLIST>${twin}${twin}`));
    await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { user } = await openHub("/samples/twin-unparsed.ofx");
    await chooseAccount(user, "Sample Brokerage");
    const table = await screen.findByRole("table", { name: "Not imported" });
    expect(within(table).getAllByText(/no UNIQUEID/).length).toBe(2);
    const text = errors.mock.calls.map((c) => String(c[0])).join("\n");
    expect(text).not.toContain("same key");
    errors.mockRestore();
  });
});
