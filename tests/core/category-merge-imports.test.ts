/**
 * Imports follow merged categories (goal manage-entities-redesign, task 01): GnuCash full import,
 * GnuCash bill-payment import and QuickBooks import post new transactions to the merge target
 * while the merged source is closed, never duplicate old ones, and use the source again once it is
 * reopened. Every book here is hand-built with invented names and amounts.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  commitFullGnucashImport,
  commitReviewedImport,
  commitQuickbooksImport,
  mergeCategories,
  planFullGnucashImport,
  planGnucashImport,
  planQuickbooksImport,
  reopenAccount,
  commitGnucashImport,
  type GnucashBook,
  type GnucashBookAccount,
  type GnucashBookSplit,
  type GnucashBookTransaction,
  type GnucashTransaction,
  type QuickbooksAccount,
  type QuickbooksAccountType,
  type QuickbooksBook,
  type QuickbooksDecisions,
  type QuickbooksTransaction,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => t.close());

async function accountByName(name: string) {
  const found = (await t.repos.ledger.listAccounts()).find((a) => a.name === name);
  if (found === undefined) throw new Error(`no account ${name}`);
  return found;
}

/** The account each expense split of the transaction with this external ref posted to. */
async function postedTo(ref: string): Promise<string[]> {
  const rows = await t.db.select<{ name: string }>(
    `SELECT a.name AS name FROM splits s JOIN transactions x ON x.id = s.transaction_id
       JOIN accounts a ON a.id = s.account_id
      WHERE x.external_ref = ? AND a.type = 'EXPENSE' ORDER BY s.id`,
    [ref],
  );
  return rows.map((r) => r.name);
}

async function countRef(ref: string): Promise<number> {
  const [row] = await t.db.select<{ n: number }>(
    "SELECT COUNT(*) AS n FROM transactions WHERE external_ref = ?",
    [ref],
  );
  return row.n;
}

// ---------------------------------------------------------------------------
// GnuCash
// ---------------------------------------------------------------------------

const ROOT = "root-guid";
const g = (path: string) => `g-${path}`;

function gAcct(path: string, type: string): GnucashBookAccount {
  return {
    guid: g(path),
    name: path,
    account_type: type,
    parent_guid: ROOT,
    placeholder: false,
    hidden: false,
    description: "",
    commodity_namespace: "CURRENCY",
    commodity_mnemonic: "USD",
    commodity_fraction: 100,
    full_path: path,
  };
}

let splitCounter = 0;
const gSplit = (path: string, cents: number): GnucashBookSplit => {
  splitCounter += 1;
  return {
    split_guid: `s-${splitCounter}`,
    account_guid: g(path),
    memo: "",
    action: "",
    value_cents: cents,
    reconcile_state: "n",
  };
};

const gTxn = (
  guid: string,
  date: string,
  description: string,
  expensePath: string,
  cents: number,
): GnucashBookTransaction => ({
  txn_guid: guid,
  post_date: date,
  num: "",
  description,
  currency_mnemonic: "USD",
  splits: [gSplit(expensePath, cents), gSplit("Checking", -cents)],
});

function gBook(
  accounts: GnucashBookAccount[],
  transactions: GnucashBookTransaction[],
): GnucashBook {
  const root: GnucashBookAccount = {
    ...gAcct("", "ROOT"),
    guid: ROOT,
    name: "Root Account",
    parent_guid: null,
    commodity_namespace: "",
    commodity_mnemonic: "",
    commodity_fraction: 0,
  };
  return {
    format: "sqlite",
    root_guid: ROOT,
    accounts: [root, ...accounts],
    transactions,
    skipped: [],
    counts: {
      accounts: accounts.length + 1,
      transactions: transactions.length,
      prices: 0,
      scheduled_transactions: 0,
      budgets: 0,
    },
  };
}

const NO_DECISIONS = { overlapActions: {} };

describe("GnuCash full import follows a merge", () => {
  const accounts = [
    gAcct("Checking", "BANK"),
    gAcct("Supplies", "EXPENSE"),
    gAcct("Tools", "EXPENSE"),
  ];

  async function firstImport() {
    const first = gBook(accounts, [gTxn("t1", "2026-01-10", "Hardware order", "Supplies", 1000)]);
    await commitFullGnucashImport(t.repos, first, NO_DECISIONS);
    const supplies = await accountByName("Supplies");
    const tools = await accountByName("Tools");
    return { supplies, tools };
  }

  it("posts new transactions to the target, shows its name, keeps the guid link on the source and does not duplicate", async () => {
    const { supplies, tools } = await firstImport();
    await mergeCategories(t.repos, [supplies.id], tools.id);

    const second = gBook(accounts, [
      gTxn("t1", "2026-01-10", "Hardware order", "Supplies", 1000),
      gTxn("t2", "2026-02-10", "Second order", "Supplies", 2500),
      gTxn("t3", "2026-02-11", "Own category", "Tools", 300),
    ]);
    const plan = await planFullGnucashImport(t.repos, second);
    const planned = plan.accounts.find((a) => a.guid === g("Supplies"));
    expect(planned?.ledger_account_id).toBe(supplies.id);
    expect(planned?.posting_account_id).toBe(tools.id);
    expect(planned?.reason).toContain("Tools");
    expect(plan.already_imported.map((a) => a.txn_guid)).toEqual(["t1"]);
    expect(plan.new.map((n) => n.txn_guid)).toEqual(["t2", "t3"]);

    await commitFullGnucashImport(t.repos, second, NO_DECISIONS);

    expect(await postedTo("t2")).toEqual(["Tools"]);
    expect(await postedTo("t3")).toEqual(["Tools"]);
    expect(await postedTo("t1")).toEqual(["Tools"]);
    expect(await countRef("t1")).toBe(1);
    expect((await accountByName("Supplies")).gnucash_guid).toBe(g("Supplies"));
    expect((await accountByName("Tools")).gnucash_guid).toBe(g("Tools"));
  });

  it("uses the source again once it is reopened", async () => {
    const { supplies, tools } = await firstImport();
    await mergeCategories(t.repos, [supplies.id], tools.id);
    await reopenAccount(t.repos, supplies.id);

    const next = gBook(accounts, [gTxn("t4", "2026-03-01", "After reopening", "Supplies", 700)]);
    const plan = await planFullGnucashImport(t.repos, next);
    expect(plan.accounts.find((a) => a.guid === g("Supplies"))?.posting_account_id).toBeUndefined();
    await commitFullGnucashImport(t.repos, next, NO_DECISIONS);
    expect(await postedTo("t4")).toEqual(["Supplies"]);
  });

  it("follows the merge when the closed source is an explicit match and the target has its own guid", async () => {
    await firstImport();
    const tools = await accountByName("Tools");
    const root = (await t.repos.ledger.getSystemAccount("root_expense"))?.id as number;
    const oldStuff = await t.repos.ledger.insertAccount({
      name: "Old stuff",
      type: "EXPENSE",
      parent_id: root,
    });
    await mergeCategories(t.repos, [oldStuff.id], tools.id);
    expect((await accountByName("Old stuff")).archived).toBe(true);

    const book = gBook(
      [...accounts, gAcct("Legacy", "EXPENSE")],
      [gTxn("t5", "2026-03-05", "Legacy purchase", "Legacy", 900)],
    );
    const options = { accountMatches: { [g("Legacy")]: oldStuff.id } };
    const plan = await planFullGnucashImport(t.repos, book, options);
    const legacy = plan.accounts.find((a) => a.guid === g("Legacy"));
    expect(legacy).toMatchObject({
      action: "match",
      ledger_account_id: oldStuff.id,
      posting_account_id: tools.id,
    });
    expect(legacy?.reason).toContain("Tools");

    await commitFullGnucashImport(t.repos, book, NO_DECISIONS, options);

    expect(await postedTo("t5")).toEqual(["Tools"]);
    expect((await accountByName("Old stuff")).gnucash_guid).toBe(g("Legacy"));
    expect((await accountByName("Tools")).gnucash_guid).toBe(g("Tools"));
  });

  it("posts a new subcategory of a merged category under the target", async () => {
    const { supplies, tools } = await firstImport();
    await mergeCategories(t.repos, [supplies.id], tools.id);
    const sub: GnucashBookAccount = {
      ...gAcct("Supplies:Screws", "EXPENSE"),
      name: "Screws",
      parent_guid: g("Supplies"),
    };
    const book = gBook([...accounts, sub], []);
    await commitFullGnucashImport(t.repos, book, NO_DECISIONS);
    expect((await accountByName("Screws")).parent_id).toBe(tools.id);
  });
});

describe("GnuCash bill-payment import follows a merge", () => {
  it("posts a new payment to the target and shows why", async () => {
    const first = gBook(
      [gAcct("Checking", "BANK"), gAcct("Supplies", "EXPENSE"), gAcct("Tools", "EXPENSE")],
      [],
    );
    await commitFullGnucashImport(t.repos, first, NO_DECISIONS);
    const supplies = await accountByName("Supplies");
    const tools = await accountByName("Tools");
    await t.repos.payees.insert({ name: "Hardware order" });
    await mergeCategories(t.repos, [supplies.id], tools.id);

    const txn: GnucashTransaction = {
      txn_guid: "b1",
      post_date: "2026-04-01",
      description: "Hardware order",
      currency_mnemonic: "USD",
      splits: [
        {
          split_guid: "bs1",
          account_guid: g("Supplies"),
          memo: "",
          action: "",
          value_cents: 1200,
          reconcile_state: "n",
        },
        {
          split_guid: "bs2",
          account_guid: g("Checking"),
          memo: "",
          action: "",
          value_cents: -1200,
          reconcile_state: "n",
        },
      ],
    } as unknown as GnucashTransaction;
    const list = { transactions: [txn], errors: [] } as never;
    const options = { accountGuids: [g("Checking")] };

    const plan = await planGnucashImport(t.repos, list, options);
    expect(plan.new).toHaveLength(1);
    expect(plan.new[0].categoryId).toBe(tools.id);
    expect(plan.new[0].reason).toContain("Tools");

    await commitGnucashImport(t.db, t.repos, {
      approvedNewTxnGuids: ["b1"],
      approvedUpdateTxnGuids: [],
      approvedMergeTxnGuids: [],
      list,
      options,
    });
    expect(await postedTo("b1")).toEqual(["Tools"]);
  });
});

// ---------------------------------------------------------------------------
// QuickBooks
// ---------------------------------------------------------------------------

const k = (name: string) => `acct:${name.toLowerCase()}`;
let row = 0;
const qAcct = (name: string, qbType: QuickbooksAccountType): QuickbooksAccount => {
  row += 1;
  return {
    key: k(name),
    full_name: name,
    name,
    parent_key: null,
    number: null,
    qb_type: qbType,
    qb_type_label: qbType,
    detail_type: null,
    description: null,
    balance_cents: null,
    hidden: false,
    source: { file: "accounts.IIF", sheet: null, row },
  };
};
const qTxn = (key: string, date: string, expense: string, cents: number): QuickbooksTransaction => {
  row += 1;
  const source = { file: "journal.IIF", sheet: null, row };
  return {
    key,
    date,
    txn_type: "Check",
    num: "",
    name: "Hardware order",
    memo: "",
    lines: [
      { account_key: k(expense), amount_cents: cents, memo: "", source },
      { account_key: k("Checking"), amount_cents: -cents, memo: "", source },
    ],
    source,
  };
};
const qBook = (accounts: QuickbooksAccount[], transactions: QuickbooksTransaction[]) =>
  ({
    files: [{ name: "company.IIF", detected: "iif", sheet: null }],
    accounts,
    transactions,
    skipped_transactions: [],
    unparsed: [],
    rows: [],
  }) as QuickbooksBook;

const FULL = { mode: "full_history" } as const;
const NO_QB: QuickbooksDecisions = { accountActions: {}, duplicateActions: {} };

async function qbPostedTo(key: string): Promise<string[]> {
  const rows = await t.db.select<{ name: string }>(
    `SELECT a.name AS name FROM quickbooks_import_txns q JOIN splits s ON s.transaction_id = q.transaction_id
       JOIN accounts a ON a.id = s.account_id
      WHERE q.txn_key = ? AND a.type = 'EXPENSE' ORDER BY s.id`,
    [key],
  );
  return rows.map((r) => r.name);
}

describe("QuickBooks import follows a merge", () => {
  const accounts = [
    qAcct("Checking", "bank"),
    qAcct("Supplies", "expense"),
    qAcct("Tools", "expense"),
  ];

  async function firstImport() {
    const book = qBook(accounts, [qTxn("q1", "2026-01-10", "Supplies", 1000)]);
    const plan = await planQuickbooksImport(t.repos, book, FULL);
    await commitQuickbooksImport(t.repos, plan, NO_QB);
    return { supplies: await accountByName("Supplies"), tools: await accountByName("Tools") };
  }

  it("posts new transactions to the target, shows its name, keeps the link and does not duplicate", async () => {
    const { supplies, tools } = await firstImport();
    await mergeCategories(t.repos, [supplies.id], tools.id);

    const second = qBook(accounts, [
      qTxn("q1", "2026-01-10", "Supplies", 1000),
      qTxn("q2", "2026-02-10", "Supplies", 2500),
    ]);
    const plan = await planQuickbooksImport(t.repos, second, FULL);
    const planned = plan.accounts.find((a) => a.key === k("Supplies"));
    expect(planned).toMatchObject({ action: "already_imported", ledger_account_id: supplies.id });
    expect(planned?.reason).toContain("Tools");
    expect(plan.already_imported.map((a) => a.key)).toEqual(["q1"]);
    expect(plan.new_transactions.map((n) => n.key)).toEqual(["q2"]);

    await commitQuickbooksImport(t.repos, plan, NO_QB);

    expect(await qbPostedTo("q2")).toEqual(["Tools"]);
    // the merge itself moved the old transaction; the re-import did not add another
    expect(await qbPostedTo("q1")).toEqual(["Tools"]);
    const [{ n }] = await t.db.select<{ n: number }>(
      "SELECT COUNT(*) AS n FROM quickbooks_import_txns WHERE txn_key = 'q1'",
    );
    expect(n).toBe(1);
    const links = await t.repos.quickbooks.listAccountLinks();
    expect(links.find((l) => l.qb_key === k("Supplies"))?.account_id).toBe(supplies.id);
  });

  it("uses the source again once it is reopened", async () => {
    const { supplies, tools } = await firstImport();
    await mergeCategories(t.repos, [supplies.id], tools.id);
    await reopenAccount(t.repos, supplies.id);
    const next = qBook(accounts, [qTxn("q3", "2026-03-01", "Supplies", 700)]);
    await commitQuickbooksImport(t.repos, await planQuickbooksImport(t.repos, next, FULL), NO_QB);
    expect(await qbPostedTo("q3")).toEqual(["Supplies"]);
  });

  it("follows the merge for an explicit match to a closed source, link kept on the source", async () => {
    const { tools } = await firstImport();
    const root = (await t.repos.ledger.getSystemAccount("root_expense"))?.id as number;
    const oldStuff = await t.repos.ledger.insertAccount({
      name: "Old stuff",
      type: "EXPENSE",
      parent_id: root,
    });
    await mergeCategories(t.repos, [oldStuff.id], tools.id);

    const book = qBook(
      [...accounts, qAcct("Legacy", "expense")],
      [qTxn("q4", "2026-03-05", "Legacy", 900)],
    );
    const plan = await planQuickbooksImport(t.repos, book, FULL);
    await commitQuickbooksImport(t.repos, plan, {
      accountActions: { [k("Legacy")]: { action: "match", account_id: oldStuff.id } },
      duplicateActions: {},
    });

    expect(await qbPostedTo("q4")).toEqual(["Tools"]);
    const links = await t.repos.quickbooks.listAccountLinks();
    expect(links.find((l) => l.qb_key === k("Legacy"))?.account_id).toBe(oldStuff.id);
  });
});

describe("workbook import follows a merge", () => {
  it("posts a row that names a closed, merged category to the target, and to the source after reopening", async () => {
    const root = (await t.repos.ledger.getSystemAccount("root_expense"))?.id as number;
    const supplies = await t.repos.ledger.insertAccount({
      name: "Supplies",
      type: "EXPENSE",
      parent_id: root,
    });
    const tools = await t.repos.ledger.insertAccount({
      name: "Tools",
      type: "EXPENSE",
      parent_id: root,
    });
    await mergeCategories(t.repos, [supplies.id], tools.id);

    const importRow = (id: string, col: number) => ({
      id,
      payee_name: "Hardware order",
      account_name: "Everyday",
      account_kind: "checking" as const,
      category_name: "Supplies",
      date: col === 2 ? "2026-04-01" : "2026-05-01",
      amount_cents: -1500,
      source_sheet: "Sheet",
      source_row: 2,
      source_col: col,
      occurrence_index: 1,
      memo: null,
      dedup: { kind: "new" as const },
    });
    const commit = (id: string, col: number, hash: string) =>
      commitReviewedImport(t.repos, {
        source_file: "book.xlsx",
        content_hash: hash,
        rows: [importRow(id, col)],
      });
    const lastExpenseAccount = async () => {
      const [r] = await t.db.select<{ name: string }>(
        `SELECT a.name AS name FROM splits s JOIN accounts a ON a.id = s.account_id
          WHERE a.type = 'EXPENSE' ORDER BY s.id DESC LIMIT 1`,
      );
      return r.name;
    };

    await commit("r1", 2, "hash-1");
    expect(await lastExpenseAccount()).toBe("Tools");

    await reopenAccount(t.repos, supplies.id);
    await commit("r2", 3, "hash-2");
    expect(await lastExpenseAccount()).toBe("Supplies");
  });
});
