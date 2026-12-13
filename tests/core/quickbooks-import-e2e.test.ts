/**
 * QuickBooks import, end to end (goal quickbooks-import, task 06): the synthetic
 * "Cedar Lane Bakery" fixtures go file text -> parseQuickbooksFiles -> planQuickbooksImport
 * -> commitQuickbooksImport on a fresh in-memory book per test. Every expected balance is
 * an integer-cent literal worked out by hand from the fixture rows (see the comments next
 * to each constant), never recomputed by the code under test.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  commitQuickbooksImport,
  parseQuickbooksFiles,
  planQuickbooksImport,
  type AccountSubtype,
  type AccountSystemRole,
  type AccountType,
  type LedgerAccount,
  type QuickbooksDecisions,
  type QuickbooksFileInput,
  type QuickbooksImportOptions,
  type QuickbooksImportSummary,
  type QuickbooksPlan,
  type TrackerWorkbook,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../fixtures/quickbooks");
const read = (name: string): string => readFileSync(resolve(DIR, name), "utf8");
const text = (name: string): QuickbooksFileInput => ({ name, kind: "text", text: read(name) });
const workbook = (): QuickbooksFileInput => ({
  name: "qbo-workbook.xlsx",
  kind: "workbook",
  workbook: JSON.parse(read("qbo-workbook.json")) as TrackerWorkbook,
});

const DESKTOP_JOURNAL = (): QuickbooksFileInput[] => [
  text("qbd-lists.iif"),
  text("qbd-journal.csv"),
];
const DESKTOP_IIF = (): QuickbooksFileInput[] => [
  text("qbd-lists.iif"),
  text("qbd-transactions.iif"),
];
const ONLINE_CSV = (): QuickbooksFileInput[] => [
  text("qbo-account-list.csv"),
  text("qbo-journal.csv"),
];
const ONLINE_WORKBOOK = (): QuickbooksFileInput[] => [workbook()];

const NO_DECISIONS: QuickbooksDecisions = { accountActions: {}, duplicateActions: {} };
const FULL: QuickbooksImportOptions = { mode: "full_history" };
const OPENING_DATE = "2025-12-31";
const OPENING: QuickbooksImportOptions = {
  mode: "opening_balances",
  openingBalanceDate: OPENING_DATE,
};

let t: TestDb;

beforeEach(() => {
  t = openTestDb();
});

afterEach(() => {
  t.close();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function importFiles(
  inputs: QuickbooksFileInput[],
  options: QuickbooksImportOptions = FULL,
  decisions: QuickbooksDecisions = NO_DECISIONS,
): Promise<{ plan: QuickbooksPlan; summary: QuickbooksImportSummary }> {
  const book = parseQuickbooksFiles(inputs);
  const plan = await planQuickbooksImport(t.repos, book, options);
  const summary = await commitQuickbooksImport(t.repos, plan, decisions);
  return { plan, summary };
}

async function system(role: AccountSystemRole): Promise<LedgerAccount> {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

async function userAccounts(): Promise<LedgerAccount[]> {
  return (await t.repos.ledger.listAccounts()).filter((a) => a.system_role === null);
}

/** Every non-system account as [name, type, subtype, parent name, archived], sorted by name. */
async function accountShape(): Promise<
  [string, AccountType, AccountSubtype | null, string, boolean][]
> {
  const all = await t.repos.ledger.listAccounts();
  const byId = new Map(all.map((a) => [a.id, a]));
  return all
    .filter((a) => a.system_role === null)
    .map((a): [string, AccountType, AccountSubtype | null, string, boolean] => [
      a.name,
      a.type,
      a.subtype,
      a.parent_id === null ? "" : (byId.get(a.parent_id)?.name ?? "?"),
      a.archived,
    ])
    .sort((x, y) => x[0].localeCompare(y[0]));
}

/** Non-zero raw (debit-positive) balances by account name, via the ledger repository. */
async function balancesByName(): Promise<Record<string, number>> {
  const all = await t.repos.ledger.listAccounts();
  const byId = new Map(all.map((a) => [a.id, a]));
  const out: Record<string, number> = {};
  for (const row of await t.repos.ledger.sumSplitsByAccount()) {
    if (row.balance_cents === 0) continue;
    const account = byId.get(row.account_id);
    if (account === undefined) throw new Error(`no account ${row.account_id}`);
    const name = account.name;
    expect(out[name], `account name ${name} is unique`).toBeUndefined();
    out[name] = row.balance_cents;
  }
  return out;
}

interface LedgerTxn {
  id: number;
  date: string;
  splits: number[];
}

/** Every transaction with its split amounts, collected with the ledger repository. */
async function ledgerTransactions(): Promise<LedgerTxn[]> {
  const byId = new Map<number, LedgerTxn>();
  for (const account of await t.repos.ledger.listAccounts()) {
    for (const split of await t.repos.ledger.listSplitsForAccount(account.id)) {
      const txn = byId.get(split.transaction_id) ?? {
        id: split.transaction_id,
        date: split.date,
        splits: [],
      };
      txn.splits.push(split.amount_cents);
      byId.set(split.transaction_id, txn);
    }
  }
  return [...byId.values()]
    .map((txn) => ({ ...txn, splits: [...txn.splits].sort((a, b) => a - b) }))
    .sort((a, b) => a.id - b.id);
}

async function counts(): Promise<{
  accounts: number;
  transactions: number;
  splits: number;
  payees: number;
}> {
  const txns = await ledgerTransactions();
  return {
    accounts: (await t.repos.ledger.listAccounts()).length,
    transactions: txns.length,
    splits: txns.reduce((n, txn) => n + txn.splits.length, 0),
    payees: (await t.repos.payees.list({ includeArchived: true })).length,
  };
}

async function importRows(): Promise<
  {
    mode: string;
    file_names: string;
    accounts_created: number;
    accounts_matched: number;
    transactions_imported: number;
    transactions_linked: number;
  }[]
> {
  return t.db.select(
    `SELECT mode, file_names, accounts_created, accounts_matched, transactions_imported,
            transactions_linked
     FROM quickbooks_imports ORDER BY id`,
  );
}

async function txnLink(key: string): Promise<{ transaction_id: number; linked: number } | null> {
  const rows = await t.db.select<{ transaction_id: number; linked: number }>(
    "SELECT transaction_id, linked FROM quickbooks_import_txns WHERE txn_key = ?",
    [key],
  );
  return rows[0] ?? null;
}

async function existing(
  name: string,
  type: AccountType,
  subtype: AccountSubtype | null = null,
): Promise<LedgerAccount> {
  const root: Record<AccountType, AccountSystemRole> = {
    ASSET: "root_asset",
    LIABILITY: "root_liability",
    INCOME: "root_income",
    EXPENSE: "root_expense",
    EQUITY: "root_equity",
  };
  return t.repos.ledger.insertAccount({
    name,
    type,
    subtype,
    parent_id: (await system(root[type])).id,
  });
}

// ---------------------------------------------------------------------------
// Expected values, worked out by hand from the fixtures
// ---------------------------------------------------------------------------

/** qbd-lists.iif: 20 ACCNT rows minus the NONPOSTING "Purchase Orders" = 19 accounts. */
const DESKTOP_ACCOUNTS: [string, AccountType, AccountSubtype | null, string, boolean][] = [
  ["Accounts Payable", "LIABILITY", null, "Liabilities", false],
  ["Accounts Receivable", "ASSET", null, "Assets", false],
  ["Bakery Sales", "INCOME", null, "Income", false],
  ["Business Card", "LIABILITY", "credit_card", "Liabilities", false],
  ["Checking", "ASSET", "bank", "Assets", false],
  ["Electric", "EXPENSE", null, "Utilities", false],
  ["Equipment", "ASSET", null, "Assets", false],
  ["Equipment Loan", "LIABILITY", "loan", "Liabilities", false],
  ["Farmers Market Sales", "INCOME", null, "Income", true],
  ["Ingredients", "EXPENSE", null, "Expenses", false],
  ["Interest Income", "INCOME", null, "Income", false],
  ["Late Fees", "EXPENSE", null, "Expenses", false],
  ["Office Supplies", "EXPENSE", null, "Expenses", false],
  ["Owner's Equity", "EQUITY", null, "Equity", false],
  ["Prepaid Insurance", "ASSET", null, "Assets", false],
  ["Rent", "EXPENSE", null, "Expenses", false],
  ["Sales Tax Payable", "LIABILITY", null, "Liabilities", false],
  ["Savings", "ASSET", "bank", "Checking", false],
  ["Utilities", "EXPENSE", null, "Expenses", false],
];

/**
 * qbd-journal.csv, balanced Trans # 1-4, raw debit-positive cents:
 * Checking 1,200,000 (JE-1) + 123,456 (deposit) = 1,323,456; Equipment 2,500,000;
 * Equipment Loan -2,000,000; Owner's Equity -1,700,000; Bakery Sales -123,456;
 * Ingredients 45,000; Business Card -45,000; Electric 123,456; Office Supplies 30,000;
 * Utilities -123,456 (the "(1,234.56)" debit); Rent -30,000.
 */
const DESKTOP_JOURNAL_BALANCES: Record<string, number> = {
  Checking: 1323456,
  Equipment: 2500000,
  "Equipment Loan": -2000000,
  "Owner's Equity": -1700000,
  "Bakery Sales": -123456,
  Ingredients: 45000,
  "Business Card": -45000,
  Electric: 123456,
  "Office Supplies": 30000,
  Utilities: -123456,
  Rent: -30000,
};

/** qbd-transactions.iif: TRNS 101, the deposit and TRNS 103 (= journal Trans # 1-3). */
const DESKTOP_IIF_BALANCES: Record<string, number> = {
  Checking: 1323456,
  Equipment: 2500000,
  "Equipment Loan": -2000000,
  "Owner's Equity": -1700000,
  "Bakery Sales": -123456,
  Ingredients: 45000,
  "Business Card": -45000,
};

/** qbo-account-list.csv: 13 accounts. */
const ONLINE_ACCOUNTS: [string, AccountType, AccountSubtype | null, string, boolean][] = [
  ["Accounts Payable (A/P)", "LIABILITY", null, "Liabilities", false],
  ["Accounts Receivable (A/R)", "ASSET", null, "Assets", false],
  ["Checking", "ASSET", "bank", "Assets", false],
  ["Electric", "EXPENSE", null, "Utilities", false],
  ["Ingredients", "EXPENSE", null, "Expenses", false],
  ["Interest Earned", "INCOME", null, "Income", false],
  ["Owner's Investment", "EQUITY", null, "Equity", false],
  ["Rent", "EXPENSE", null, "Expenses", false],
  ["Sales", "INCOME", null, "Income", false],
  ["Savings", "ASSET", "savings", "Assets", false],
  ["Undeposited Funds", "ASSET", null, "Assets", false],
  ["Utilities", "EXPENSE", null, "Expenses", false],
  ["Visa Card", "LIABILITY", "credit_card", "Liabilities", false],
];

/**
 * qbo-journal.csv, six balanced transactions: Checking 1,000,000 + 125,000 - 8,500 - 8,500
 * - 119,050 = 988,950; Owner's Investment -1,000,000; Sales -125,000; Ingredients 32,000;
 * Visa Card -32,000; Electric 8,500 x 2 = 17,000; Rent 120,000; Interest Earned -950.
 */
const ONLINE_BALANCES: Record<string, number> = {
  Checking: 988950,
  "Owner's Investment": -1000000,
  Sales: -125000,
  Ingredients: 32000,
  "Visa Card": -32000,
  Electric: 17000,
  Rent: 120000,
  "Interest Earned": -950,
};

// ---------------------------------------------------------------------------
// Desktop, full history: qbd-lists.iif + qbd-journal.csv
// ---------------------------------------------------------------------------

describe("Desktop full history (qbd-lists.iif + qbd-journal.csv)", () => {
  it("creates every posting account with its mapped type, subtype and parent", async () => {
    await importFiles(DESKTOP_JOURNAL());
    expect(await accountShape()).toEqual(DESKTOP_ACCOUNTS);
  });

  it("imports exactly the 4 balanced journal transactions", async () => {
    const { summary } = await importFiles(DESKTOP_JOURNAL());
    expect(summary.transactions_imported).toBe(4);
    const txns = await ledgerTransactions();
    expect(txns.map((txn) => txn.date)).toEqual([
      "2026-01-02",
      "2026-01-15",
      "2026-01-20",
      "2026-02-01",
    ]);
    expect(txns.map((txn) => txn.splits)).toEqual([
      [-2000000, -1700000, 1200000, 2500000],
      [-123456, 123456],
      [-45000, 45000],
      [-123456, -30000, 30000, 123456],
    ]);
  });

  it("every imported transaction's splits sum to 0 cents", async () => {
    await importFiles(DESKTOP_JOURNAL());
    const txns = await ledgerTransactions();
    expect(txns.length).toBe(4);
    for (const txn of txns) {
      expect(
        txn.splits.reduce((a, b) => a + b, 0),
        `transaction ${txn.id}`,
      ).toBe(0);
    }
  });

  it("each account's ledger balance equals the hand-computed fixture balance", async () => {
    await importFiles(DESKTOP_JOURNAL());
    expect(await balancesByName()).toEqual(DESKTOP_JOURNAL_BALANCES);
  });

  it("records one quickbooks_imports row with the mode and counts", async () => {
    await importFiles(DESKTOP_JOURNAL());
    expect(await importRows()).toEqual([
      {
        mode: "full_history",
        file_names: JSON.stringify(["qbd-lists.iif", "qbd-journal.csv"]),
        accounts_created: 19,
        accounts_matched: 0,
        transactions_imported: 4,
        transactions_linked: 0,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Online, full history: CSV pair and the workbook
// ---------------------------------------------------------------------------

describe("Online full history (qbo-account-list.csv + qbo-journal.csv, qbo-workbook.json)", () => {
  it.each([
    ["CSV pair", ONLINE_CSV],
    ["workbook", ONLINE_WORKBOOK],
  ])("%s creates the 13 Account List accounts", async (_label, inputs) => {
    await importFiles(inputs());
    expect(await accountShape()).toEqual(ONLINE_ACCOUNTS);
  });

  it.each([
    ["CSV pair", ONLINE_CSV],
    ["workbook", ONLINE_WORKBOOK],
  ])("%s imports 6 transactions with the hand-computed balances", async (_label, inputs) => {
    const { summary } = await importFiles(inputs());
    expect(summary.transactions_imported).toBe(6);
    expect(await balancesByName()).toEqual(ONLINE_BALANCES);
  });

  it("the CSV pair and the workbook produce the same accounts, transactions and totals", async () => {
    await importFiles(ONLINE_CSV());
    const csvAccounts = await accountShape();
    const csvBalances = await balancesByName();
    const csvTxns = (await ledgerTransactions()).map((txn) => [txn.date, txn.splits]);
    t.close();
    t = openTestDb();
    await importFiles(ONLINE_WORKBOOK());
    expect(await accountShape()).toEqual(csvAccounts);
    expect(await balancesByName()).toEqual(csvBalances);
    expect((await ledgerTransactions()).map((txn) => [txn.date, txn.splits])).toEqual(csvTxns);
  });
});

// ---------------------------------------------------------------------------
// Desktop IIF transactions
// ---------------------------------------------------------------------------

describe("Desktop IIF transactions (qbd-lists.iif + qbd-transactions.iif)", () => {
  it("imports the 3 balanced TRNS/SPL blocks with the hand-computed balances", async () => {
    const { summary } = await importFiles(DESKTOP_IIF());
    expect(summary.transactions_imported).toBe(3);
    expect(await balancesByName()).toEqual(DESKTOP_IIF_BALANCES);
  });

  it("matches the journal CSV's import of the same 3 entries", async () => {
    await importFiles(DESKTOP_JOURNAL());
    const journalTxns = (await ledgerTransactions()).map((txn) => [txn.date, txn.splits]);
    const journalBalances = await balancesByName();
    t.close();
    t = openTestDb();
    await importFiles(DESKTOP_IIF());
    const iifTxns = (await ledgerTransactions()).map((txn) => [txn.date, txn.splits]);
    // Journal Trans # 4 (2026-02-01) is the only extra entry and touches income-statement
    // accounts only, so every balance-sheet balance is the same.
    expect(iifTxns).toEqual(journalTxns.slice(0, 3));
    const balanceSheet = [
      "Checking",
      "Equipment",
      "Equipment Loan",
      "Owner's Equity",
      "Business Card",
    ];
    const iifBalances = await balancesByName();
    for (const name of balanceSheet) {
      expect(iifBalances[name], name).toBe(journalBalances[name]);
    }
  });
});

// ---------------------------------------------------------------------------
// Opening-balances mode
// ---------------------------------------------------------------------------

describe("opening-balances mode (qbd-lists.iif + qbd-journal.csv)", () => {
  it("imports no history transactions, only one opening transaction per non-zero asset or liability", async () => {
    const { plan, summary } = await importFiles(DESKTOP_JOURNAL(), OPENING);
    // Non-zero ASSET/LIABILITY balances in qbd-lists.iif: Checking, Equipment, Business
    // Card, Equipment Loan. Equity (Owner's Equity) is excluded by task 03.
    expect(plan.new_transactions.map((txn) => txn.key).sort()).toEqual([
      `ob:acct:business card:${OPENING_DATE}`,
      `ob:acct:checking:${OPENING_DATE}`,
      `ob:acct:equipment loan:${OPENING_DATE}`,
      `ob:acct:equipment:${OPENING_DATE}`,
    ]);
    expect(summary.transactions_imported).toBe(4);
    const txns = await ledgerTransactions();
    expect(txns.length).toBe(4);
    expect(txns.every((txn) => txn.date === OPENING_DATE)).toBe(true);
  });

  it("books each opening transaction against the opening_balances system account", async () => {
    await importFiles(DESKTOP_JOURNAL(), OPENING);
    const opening = await system("opening_balances");
    const splits = await t.repos.ledger.listSplitsForAccount(opening.id);
    expect(splits.map((split) => split.amount_cents).sort((a, b) => a - b)).toEqual([
      -2500000, -1323456, 45000, 2000000,
    ]);
    expect(new Set(splits.map((split) => split.transaction_id)).size).toBe(4);
  });

  it("ends with the same asset and liability balances as the full-history import", async () => {
    await importFiles(DESKTOP_JOURNAL(), OPENING);
    // Opening Balances = -(1,323,456 + 2,500,000 - 45,000 - 2,000,000) = -1,778,456.
    expect(await balancesByName()).toEqual({
      Checking: 1323456,
      Equipment: 2500000,
      "Business Card": -45000,
      "Equipment Loan": -2000000,
      "Opening Balances": -1778456,
    });
    for (const name of ["Checking", "Equipment", "Business Card", "Equipment Loan"]) {
      expect((await balancesByName())[name], name).toBe(DESKTOP_JOURNAL_BALANCES[name]);
    }
  });

  it("records the import row with mode opening_balances", async () => {
    await importFiles(DESKTOP_JOURNAL(), OPENING);
    expect(await importRows()).toEqual([
      {
        mode: "opening_balances",
        file_names: JSON.stringify(["qbd-lists.iif", "qbd-journal.csv"]),
        accounts_created: 19,
        accounts_matched: 0,
        transactions_imported: 4,
        transactions_linked: 0,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Idempotence
// ---------------------------------------------------------------------------

describe("idempotent re-import", () => {
  const cases: [string, () => QuickbooksFileInput[], string[]][] = [
    ["Desktop journal", DESKTOP_JOURNAL, ["trn:1", "trn:2", "trn:3", "trn:4"]],
    ["Online CSV", ONLINE_CSV, []],
  ];

  it.each(cases)(
    "%s: the second plan shows every account and transaction as already imported",
    async (_label, inputs, trnKeys) => {
      const first = await importFiles(inputs());
      const second = await planQuickbooksImport(t.repos, parseQuickbooksFiles(inputs()), FULL);
      expect(
        second.accounts.filter((a) => a.action !== "already_imported").map((a) => a.key),
      ).toEqual(second.accounts.filter((a) => a.qb_type === "non_posting").map((a) => a.key));
      expect(second.accounts.some((a) => a.action === "already_imported")).toBe(true);
      expect(second.new_transactions).toEqual([]);
      expect(second.possible_duplicates).toEqual([]);
      const firstKeys = first.plan.new_transactions.map((txn) => txn.key).sort();
      expect(second.already_imported.map((a) => a.key).sort()).toEqual(firstKeys);
      expect(firstKeys.length).toBe(first.summary.transactions_imported);
      if (trnKeys.length > 0) expect(firstKeys).toEqual(trnKeys);
      for (const entry of second.already_imported) {
        expect((await txnLink(entry.key))?.transaction_id).toBe(entry.transaction_id);
      }
    },
  );

  it.each(cases)(
    "%s: the second commit adds zero accounts, transactions and splits",
    async (_label, inputs) => {
      await importFiles(inputs());
      const before = await counts();
      const second = await planQuickbooksImport(t.repos, parseQuickbooksFiles(inputs()), FULL);
      await expect(commitQuickbooksImport(t.repos, second, NO_DECISIONS)).rejects.toThrow(
        ValidationError,
      );
      expect(await counts()).toEqual(before);
      expect((await importRows()).length).toBe(1);
    },
  );
});

// ---------------------------------------------------------------------------
// Duplicate linking
// ---------------------------------------------------------------------------

describe("duplicate linking against a pre-seeded bank transaction", () => {
  /** Seeds Checking + a manual $1,234.56 deposit on `date`; journal Trans # 2 is 2026-01-15. */
  async function seedDeposit(date: string): Promise<{ checkingId: number; txnId: number }> {
    const checking = await existing("Checking", "ASSET", "bank");
    const walkIn = await existing("Walk-in Sales", "INCOME");
    const txn = await t.repos.ledger.insertTransaction({
      date,
      memo: "Manual deposit",
      splits: [
        { account_id: checking.id, amount_cents: 123456 },
        { account_id: walkIn.id, amount_cents: -123456 },
      ],
    });
    return { checkingId: checking.id, txnId: txn.id };
  }

  it("offers the matching manual transaction 2 days away as a link", async () => {
    const seed = await seedDeposit("2026-01-17");
    const plan = await planQuickbooksImport(t.repos, parseQuickbooksFiles(DESKTOP_JOURNAL()), FULL);
    expect(plan.accounts.find((a) => a.key === "acct:checking")).toMatchObject({
      action: "match",
      ledger_account_id: seed.checkingId,
    });
    expect(
      plan.possible_duplicates.map((dup) => [
        dup.txn.key,
        dup.existing_transaction_id,
        dup.existing_date,
      ]),
    ).toEqual([["trn:2", seed.txnId, "2026-01-17"]]);
    expect(plan.new_transactions.map((txn) => txn.key)).toEqual(["trn:1", "trn:3", "trn:4"]);
  });

  it("committing links it instead of importing a second transaction", async () => {
    const seed = await seedDeposit("2026-01-17");
    const { summary } = await importFiles(DESKTOP_JOURNAL());
    expect(summary.transactions_linked).toBe(1);
    expect(summary.transactions_imported).toBe(3);
    expect(await txnLink("trn:2")).toEqual({ transaction_id: seed.txnId, linked: 1 });
    const txns = await ledgerTransactions();
    expect(txns.length).toBe(4);
    // Trans # 2 (2026-01-15) was not inserted; the seeded 2026-01-17 deposit stands for it.
    expect(txns.map((txn) => txn.date)).toEqual([
      "2026-01-17",
      "2026-01-02",
      "2026-01-20",
      "2026-02-01",
    ]);
    expect(txns[0].id).toBe(seed.txnId);
    // The seeded deposit stands in for Trans # 2: Checking 123,456 + 1,200,000.
    expect((await balancesByName()).Checking).toBe(1323456);
  });

  it("a manual transaction 4 days away is not offered and the entry imports", async () => {
    await seedDeposit("2026-01-19");
    const { plan, summary } = await importFiles(DESKTOP_JOURNAL());
    expect(plan.possible_duplicates).toEqual([]);
    expect(summary.transactions_imported).toBe(4);
    expect(await txnLink("trn:2")).toMatchObject({ linked: 0 });
  });
});

// ---------------------------------------------------------------------------
// Existing-account match
// ---------------------------------------------------------------------------

describe("existing fin-app accounts", () => {
  it("a non-archived account with the same type and name is matched, not duplicated", async () => {
    const rent = await existing("Rent", "EXPENSE");
    const { plan, summary } = await importFiles(DESKTOP_JOURNAL());
    expect(plan.accounts.find((a) => a.key === "acct:rent")).toMatchObject({
      action: "match",
      ledger_account_id: rent.id,
      reason: "same name and type",
    });
    expect(summary).toMatchObject({ accounts_created: 18, accounts_matched: 1 });
    expect((await userAccounts()).filter((a) => a.name === "Rent").map((a) => a.id)).toEqual([
      rent.id,
    ]);
    expect(await t.repos.quickbooks.listAccountLinks()).toContainEqual({
      qb_key: "acct:rent",
      account_id: rent.id,
    });
    // Journal Trans # 4 credits Rent 30,000 onto the matched account.
    expect(
      (await t.repos.ledger.sumSplitsByAccount()).find((r) => r.account_id === rent.id),
    ).toEqual({ account_id: rent.id, balance_cents: -30000 });
  });

  it("an archived account with the same name is not matched; a new account is created", async () => {
    const old = await existing("Equipment", "ASSET");
    await t.repos.ledger.archiveAccount(old.id);
    const { plan } = await importFiles(DESKTOP_JOURNAL());
    const equipment = plan.accounts.find((a) => a.key === "acct:equipment");
    expect(equipment).toMatchObject({ action: "create", ledger_account_id: null });
    expect(equipment?.match_candidates).toContainEqual({
      account_id: old.id,
      name: "Equipment",
      type: "ASSET",
      archived: true,
    });
    const named = (await userAccounts()).filter((a) => a.name === "Equipment");
    expect(named.map((a) => [a.id === old.id, a.archived])).toEqual([
      [true, true],
      [false, false],
    ]);
    const balances = await t.repos.ledger.sumSplitsByAccount();
    const created = named.find((a) => a.id !== old.id) as LedgerAccount;
    expect(balances.find((r) => r.account_id === created.id)?.balance_cents).toBe(2500000);
    expect(balances.find((r) => r.account_id === old.id)?.balance_cents ?? 0).toBe(0);
  });
});
