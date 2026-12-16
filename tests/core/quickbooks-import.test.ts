/**
 * QuickBooks import plan + atomic commit (goal quickbooks-import, task 03). Every
 * `QuickbooksBook` here is a hand-built literal (the parser is task 02's); the database is
 * an in-memory book with the real migrations.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ValidationError,
  commitQuickbooksImport,
  planQuickbooksImport,
  summarizeQuickbooksImport,
  type AccountSubtype,
  type AccountSystemRole,
  type AccountType,
  type LedgerAccount,
  type QuickbooksAccount,
  type QuickbooksAccountPlan,
  type QuickbooksAccountType,
  type QuickbooksBook,
  type QuickbooksDecisions,
  type QuickbooksPlan,
  type QuickbooksTransaction,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;

beforeEach(() => {
  t = openTestDb();
});

afterEach(() => {
  t.close();
});

// ---------------------------------------------------------------------------
// Book builders
// ---------------------------------------------------------------------------

const NO_DECISIONS: QuickbooksDecisions = { accountActions: {}, duplicateActions: {} };
const FULL = { mode: "full_history" } as const;

function k(fullName: string): string {
  return `acct:${fullName
    .split(":")
    .map((segment) => segment.trim().toLowerCase())
    .join(":")}`;
}

let row = 0;

function acct(
  fullName: string,
  qbType: QuickbooksAccountType,
  extra: Partial<QuickbooksAccount> = {},
): QuickbooksAccount {
  row += 1;
  const segments = fullName.split(":");
  return {
    key: k(fullName),
    full_name: fullName,
    name: segments[segments.length - 1],
    parent_key: segments.length === 1 ? null : k(segments.slice(0, -1).join(":")),
    number: null,
    qb_type: qbType,
    qb_type_label: qbType,
    detail_type: null,
    description: null,
    balance_cents: null,
    hidden: false,
    source: { file: "accounts.IIF", sheet: null, row },
    ...extra,
  };
}

function txn(
  key: string,
  date: string,
  lines: [string, number, string?][],
  extra: Partial<QuickbooksTransaction> = {},
): QuickbooksTransaction {
  row += 1;
  return {
    key,
    date,
    txn_type: "Check",
    num: "",
    name: "",
    memo: "",
    lines: lines.map(([fullName, cents, memo]) => ({
      account_key: k(fullName),
      amount_cents: cents,
      memo: memo ?? "",
      source: { file: "journal.IIF", sheet: null, row },
    })),
    source: { file: "journal.IIF", sheet: null, row },
    ...extra,
  };
}

function book(
  accounts: QuickbooksAccount[],
  transactions: QuickbooksTransaction[] = [],
  extra: Partial<QuickbooksBook> = {},
): QuickbooksBook {
  return {
    files: [{ name: "C:\\exports\\company.IIF", detected: "iif", sheet: null }],
    accounts,
    transactions,
    skipped_transactions: [],
    unparsed: [],
    rows: [],
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Ledger helpers
// ---------------------------------------------------------------------------

const ROOT_ROLE: Record<AccountType, AccountSystemRole> = {
  ASSET: "root_asset",
  LIABILITY: "root_liability",
  INCOME: "root_income",
  EXPENSE: "root_expense",
  EQUITY: "root_equity",
};

async function system(role: AccountSystemRole): Promise<LedgerAccount> {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

async function existing(
  name: string,
  type: AccountType,
  subtype: AccountSubtype | null = null,
  parentId?: number,
): Promise<LedgerAccount> {
  return t.repos.ledger.insertAccount({
    name,
    type,
    subtype,
    parent_id: parentId ?? (await system(ROOT_ROLE[type])).id,
  });
}

async function post(date: string, splits: [number, number][], memo: string | null = null) {
  return t.repos.ledger.insertTransaction({
    date,
    memo,
    splits: splits.map(([account_id, amount_cents]) => ({ account_id, amount_cents })),
  });
}

async function accountByName(name: string): Promise<LedgerAccount> {
  const found = (await t.repos.ledger.listAccounts()).filter((a) => a.name === name);
  if (found.length !== 1)
    throw new Error(`expected one account named ${name}, got ${found.length}`);
  return found[0];
}

function accountPlan(plan: QuickbooksPlan, fullName: string): QuickbooksAccountPlan {
  const found = plan.accounts.find((account) => account.key === k(fullName));
  if (found === undefined) throw new Error(`no plan for ${fullName}`);
  return found;
}

async function count(table: string): Promise<number> {
  const rows = await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return rows[0].n;
}

const TABLES = [
  "accounts",
  "transactions",
  "splits",
  "payees",
  "quickbooks_imports",
  "quickbooks_import_accounts",
  "quickbooks_import_txns",
];

async function tableCounts(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of TABLES) counts[table] = await count(table);
  return counts;
}

async function splitsOf(transactionId: number) {
  return t.db.select<{
    account_id: number;
    amount_cents: number;
    memo: string | null;
    reconcile_state: string;
  }>(
    "SELECT account_id, amount_cents, memo, reconcile_state FROM splits WHERE transaction_id = ? ORDER BY id",
    [transactionId],
  );
}

// ---------------------------------------------------------------------------
// Plan: accounts
// ---------------------------------------------------------------------------

describe("plan accounts", () => {
  it("plans create, match, skip and unknown-type accounts in book order", async () => {
    const checking = await existing("Checking", "ASSET", "bank");
    await existing("Brokerage", "ASSET");
    const b = book([
      acct("Checking", "bank", { detail_type: "Checking", balance_cents: 1000 }),
      acct("Savings", "bank", { detail_type: "Savings" }),
      acct("Petty Cash", "bank", { detail_type: "Cash on hand" }),
      acct("Reserve", "bank", { detail_type: "Money Market" }),
      acct("Mystery", "unknown", { balance_cents: 700 }),
      acct("Purchase Orders", "non_posting"),
      acct("Visa", "credit_card"),
      acct("Mortgage", "long_term_liability"),
    ]);
    const plan = await planQuickbooksImport(t.repos, b, FULL);

    expect(plan.accounts.map((a) => a.full_name)).toEqual(b.accounts.map((a) => a.full_name));
    expect(accountPlan(plan, "Checking")).toMatchObject({
      action: "match",
      ledger_account_id: checking.id,
      ledger_type: "ASSET",
      reason: "same name and type",
      qb_balance_cents: 1000,
    });
    expect(accountPlan(plan, "Savings")).toMatchObject({
      action: "create",
      ledger_type: "ASSET",
      subtype: "savings",
      reason: null,
    });
    expect(accountPlan(plan, "Petty Cash").subtype).toBe("cash");
    expect(accountPlan(plan, "Reserve").subtype).toBe("savings");
    expect(accountPlan(plan, "Visa")).toMatchObject({
      ledger_type: "LIABILITY",
      subtype: "credit_card",
    });
    expect(accountPlan(plan, "Mortgage")).toMatchObject({
      ledger_type: "LIABILITY",
      subtype: "loan",
    });
    expect(accountPlan(plan, "Mystery")).toMatchObject({
      action: "create",
      ledger_type: null,
      subtype: null,
      reason: "choose a type",
      qb_balance_cents: null,
      computed_balance_cents: null,
    });
    expect(accountPlan(plan, "Purchase Orders")).toMatchObject({
      action: "skip",
      reason: "non-posting accounts hold no balance",
    });
    // Unknown type: candidates of every type, system/placeholder accounts excluded, by name.
    const mysteryCandidates = accountPlan(plan, "Mystery").match_candidates;
    expect(mysteryCandidates.map((c) => c.name)).toEqual(["Brokerage", "Checking"]);
    // Typed: only the mapped type.
    expect(accountPlan(plan, "Visa").match_candidates).toEqual([]);
  });

  it("plain bank detail types stay bank", async () => {
    const plan = await planQuickbooksImport(
      t.repos,
      book([acct("Operating", "bank", { detail_type: "Checking" }), acct("Main", "bank")]),
      FULL,
    );
    expect(accountPlan(plan, "Operating").subtype).toBe("bank");
    expect(accountPlan(plan, "Main").subtype).toBe("bank");
  });

  it("never suggests an archived account but offers it as a candidate", async () => {
    const visa = await existing("Visa", "LIABILITY", "credit_card");
    await t.repos.ledger.archiveAccount(visa.id);
    const plan = await planQuickbooksImport(t.repos, book([acct("visa ", "credit_card")]), FULL);
    const visaPlan = plan.accounts[0];
    expect(visaPlan.action).toBe("create");
    expect(visaPlan.match_candidates).toEqual([
      { account_id: visa.id, name: "Visa", type: "LIABILITY", archived: true },
    ]);
  });

  it("does not suggest when two live accounts share the name", async () => {
    const parent = await existing("Home", "EXPENSE");
    await existing("Supplies", "EXPENSE");
    await existing("Supplies", "EXPENSE", null, parent.id);
    const plan = await planQuickbooksImport(t.repos, book([acct("Supplies", "expense")]), FULL);
    expect(plan.accounts[0].action).toBe("create");
    expect(plan.accounts[0].match_candidates.map((c) => c.name)).toEqual([
      "Home",
      "Supplies",
      "Supplies",
    ]);
  });

  it("marks hidden accounts archived and appends the inactive reason", async () => {
    await existing("Old Card", "LIABILITY", "credit_card");
    const plan = await planQuickbooksImport(
      t.repos,
      book([
        acct("Old Bank", "bank", { hidden: true }),
        acct("Mystery", "unknown", { hidden: true }),
        acct("Old Card", "credit_card", { hidden: true }),
        acct("Old Orders", "non_posting", { hidden: true }),
      ]),
      FULL,
    );
    expect(accountPlan(plan, "Old Bank")).toMatchObject({
      action: "create",
      archived: true,
      reason: "inactive in QuickBooks",
    });
    expect(accountPlan(plan, "Mystery").reason).toBe("choose a type; inactive in QuickBooks");
    expect(accountPlan(plan, "Old Card")).toMatchObject({
      action: "match",
      reason: "same name and type; inactive in QuickBooks",
    });
    expect(accountPlan(plan, "Old Orders").reason).toBe(
      "non-posting accounts hold no balance; inactive in QuickBooks",
    );
  });

  it("creates hidden accounts archived, including a suggested match switched to create", async () => {
    const card = await existing("Old Card", "LIABILITY", "credit_card");
    const b = book([
      acct("Old Bank", "bank", { hidden: true }),
      acct("Old Card", "credit_card", { hidden: true }),
      acct("Live Bank", "bank"),
    ]);
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    expect(accountPlan(plan, "Old Card").action).toBe("match");
    await commitQuickbooksImport(t.repos, plan, {
      accountActions: {
        [k("Old Card")]: { action: "create", ledger_type: "LIABILITY", subtype: "credit_card" },
      },
      duplicateActions: {},
    });
    const accounts = await t.repos.ledger.listAccounts();
    const oldCards = accounts.filter((a) => a.name === "Old Card");
    expect(oldCards).toHaveLength(2);
    const createdCard = oldCards.find((a) => a.id !== card.id) as LedgerAccount;
    expect(createdCard.archived).toBe(true);
    expect((await accountByName("Old Bank")).archived).toBe(true);
    expect((await accountByName("Live Bank")).archived).toBe(false);
  });

  it("takes the matched account's type for a match decision on an unknown-type account", async () => {
    const dues = await existing("Dues", "EXPENSE");
    const b = book([acct("Mystery", "unknown"), acct("Mystery:Sub", "expense")]);
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    expect(accountPlan(plan, "Mystery").match_candidates.map((c) => c.account_id)).toContain(
      dues.id,
    );
    const decisions: QuickbooksDecisions = {
      accountActions: { [k("Mystery")]: { action: "match", account_id: dues.id } },
      duplicateActions: {},
    };
    expect(summarizeQuickbooksImport(plan, decisions)).toMatchObject({
      accounts_created: 1,
      accounts_matched: 1,
    });
    await commitQuickbooksImport(t.repos, plan, decisions);
    const sub = await accountByName("Sub");
    expect(sub).toMatchObject({ type: "EXPENSE", parent_id: dues.id });
    expect(
      await t.db.select(
        "SELECT qb_key, account_id FROM quickbooks_import_accounts ORDER BY qb_key",
      ),
    ).toEqual([
      { qb_key: k("Mystery"), account_id: dues.id },
      { qb_key: k("Mystery:Sub"), account_id: sub.id },
    ]);
  });

  it("computes balances from the book's lines, shown normal-side", async () => {
    const b = book(
      [
        acct("Checking", "bank", { balance_cents: 48_000 }),
        acct("Visa", "credit_card", { balance_cents: 3_000 }),
        acct("Sales", "income", { balance_cents: 50_000 }),
        acct("Supplies", "expense", { balance_cents: 5_000 }),
        acct("Owner", "equity", { balance_cents: 0 }),
        acct("Mystery", "unknown", { balance_cents: 999 }),
      ],
      [
        txn("t1", "2026-01-05", [
          ["Checking", 50_000],
          ["Sales", -50_000],
        ]),
        txn("t2", "2026-01-06", [
          ["Checking", -2_000],
          ["Supplies", 2_000],
        ]),
        txn("t3", "2026-01-07", [
          ["Supplies", 3_000],
          ["Visa", -3_000],
        ]),
        txn("t4", "2026-01-08", [
          ["Mystery", 100],
          ["Checking", -100],
        ]),
      ],
    );
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    const balances = Object.fromEntries(
      plan.accounts.map((a) => [a.full_name, [a.qb_balance_cents, a.computed_balance_cents]]),
    );
    expect(balances).toEqual({
      Checking: [48_000, 47_900],
      Visa: [3_000, 3_000],
      Sales: [50_000, 50_000],
      Supplies: [5_000, 5_000],
      Owner: [0, 0],
      Mystery: [null, null],
    });

    const ob = await planQuickbooksImport(t.repos, b, {
      mode: "opening_balances",
      openingBalanceDate: "2026-01-01",
    });
    expect(ob.accounts.map((a) => a.computed_balance_cents)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(accountPlan(ob, "Checking").qb_balance_cents).toBe(48_000);
  });
});

// ---------------------------------------------------------------------------
// Plan: transactions
// ---------------------------------------------------------------------------

describe("plan transactions (full history)", () => {
  it("describes transactions and routes skipped, unparsed and non-posting ones", async () => {
    const b = book(
      [acct("Checking", "bank"), acct("Supplies", "expense"), acct("POs", "non_posting")],
      [
        txn(
          "t1",
          "2026-02-01",
          [
            ["Checking", -1_234],
            ["Supplies", 1_000],
            ["Supplies", 234],
          ],
          { txn_type: "Check", num: "101", name: " Hardware Co ", memo: "paint" },
        ),
        txn(
          "t2",
          "2026-02-02",
          [
            ["POs", 500],
            ["Supplies", -500],
          ],
          { txn_type: "Purchase Order" },
        ),
        txn(
          "t3",
          "2026-02-03",
          [
            ["Checking", 100],
            ["Supplies", -100],
          ],
          { txn_type: "Deposit" },
        ),
      ],
      {
        skipped_transactions: [
          {
            key: "t9",
            source: { file: "journal.IIF", sheet: null, row: 90 },
            date: "2026-02-09",
            description: "Invoice",
            reason: "unbalanced",
          },
        ],
        unparsed: [
          {
            source: { file: "journal.IIF", sheet: null, row: 91 },
            text: "x | y",
            reason: "unknown row",
          },
        ],
      },
    );
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    expect(plan.mode).toBe("full_history");
    expect(plan.file_names).toEqual(["company.IIF"]);
    expect(plan.new_transactions.map((x) => x.key)).toEqual(["t1", "t3"]);
    expect(plan.new_transactions[0]).toMatchObject({
      description: "Check: paint",
      check_number: "101",
      payee_name: "Hardware Co",
      total_cents: 1_234,
    });
    expect(plan.new_transactions[1]).toMatchObject({
      description: "Deposit",
      payee_name: null,
      total_cents: 100,
    });
    expect(plan.not_importable).toEqual([
      b.skipped_transactions[0],
      {
        key: "t2",
        source: b.transactions[1].source,
        date: "2026-02-02",
        description: "Purchase Order",
        reason: "uses non-posting account POs",
      },
    ]);
    expect(plan.unparsed).toEqual(b.unparsed);
    expect(plan.payees).toEqual([{ name: "Hardware Co", action: "create", payee_id: null }]);
  });

  it("reuses payees by name (case-insensitive) or normalized label", async () => {
    const acme = await t.repos.payees.insert({ name: "Acme Hardware" });
    const metro = await t.repos.payees.insert({ name: "Metro Power" });
    const b = book(
      [acct("Checking", "bank"), acct("Supplies", "expense")],
      ["ACME HARDWARE", "Metro Power - pay w/ Visa", "New Vendor"].map((name, i) =>
        txn(
          `t${i}`,
          "2026-02-01",
          [
            ["Checking", -100],
            ["Supplies", 100],
          ],
          { name },
        ),
      ),
    );
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    expect(plan.payees).toEqual([
      { name: "ACME HARDWARE", action: "reuse", payee_id: acme.id },
      { name: "Metro Power - pay w/ Visa", action: "reuse", payee_id: metro.id },
      { name: "New Vendor", action: "create", payee_id: null },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Parent resolution
// ---------------------------------------------------------------------------

describe("parent resolution", () => {
  it("creates a child retyped to EXPENSE under an ASSET parent under the expense root", async () => {
    const b = book([acct("Checking", "bank"), acct("Checking:Fees", "bank")]);
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    await commitQuickbooksImport(t.repos, plan, {
      accountActions: {
        [k("Checking:Fees")]: { action: "create", ledger_type: "EXPENSE", subtype: null },
      },
      duplicateActions: {},
    });
    const checking = await accountByName("Checking");
    expect(checking.parent_id).toBe((await system("root_asset")).id);
    expect(await accountByName("Fees")).toMatchObject({
      type: "EXPENSE",
      parent_id: (await system("root_expense")).id,
    });
  });

  it("skips a non-posting parent: nearest same-type ancestor, else the root", async () => {
    const b = book([
      acct("Overhead", "expense"),
      acct("Overhead:POs", "non_posting"),
      acct("Overhead:POs:Supplies", "expense"),
      acct("Orders", "non_posting"),
      acct("Orders:Freight", "expense"),
    ]);
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    await commitQuickbooksImport(t.repos, plan, NO_DECISIONS);
    const overhead = await accountByName("Overhead");
    expect((await accountByName("Supplies")).parent_id).toBe(overhead.id);
    expect((await accountByName("Freight")).parent_id).toBe((await system("root_expense")).id);
    expect(
      (await t.repos.ledger.listAccounts()).some((a) => a.name === "POs" || a.name === "Orders"),
    ).toBe(false);
  });

  it("keeps a matched middle account as the parent and leaves it unmodified", async () => {
    const elsewhere = await existing("Elsewhere", "EXPENSE");
    const supplies = await existing("Supplies", "EXPENSE", null, elsewhere.id);
    const b = book([
      acct("Office", "expense"),
      acct("Office:Supplies", "expense"),
      acct("Office:Supplies:Paper", "expense"),
    ]);
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    expect(accountPlan(plan, "Office:Supplies")).toMatchObject({
      action: "match",
      ledger_account_id: supplies.id,
    });
    await commitQuickbooksImport(t.repos, plan, NO_DECISIONS);
    expect((await accountByName("Paper")).parent_id).toBe(supplies.id);
    expect((await accountByName("Office")).parent_id).toBe((await system("root_expense")).id);
    expect(await t.repos.ledger.getAccount(supplies.id)).toEqual(supplies);
  });
});

// ---------------------------------------------------------------------------
// Opening balances mode
// ---------------------------------------------------------------------------

describe("opening balances mode", () => {
  const accounts = () => [
    acct("Checking", "bank", { balance_cents: 120_000 }),
    acct("Visa", "credit_card", { balance_cents: 45_000 }),
    acct("Car Loan", "long_term_liability", { balance_cents: 1_000_000 }),
    acct("Empty", "bank", { balance_cents: 0 }),
    acct("No Balance", "other_current_asset", { balance_cents: null }),
    acct("Owner", "equity", { balance_cents: 5_000 }),
    acct("Sales", "income", { balance_cents: 9_000 }),
    acct("Mystery", "unknown", { balance_cents: 7_000 }),
  ];
  const journal = () => [
    txn("j1", "2026-03-01", [
      ["Checking", 100],
      ["Sales", -100],
    ]),
  ];

  it("plans one opening-balance transaction per non-zero asset or liability balance", async () => {
    const plan = await planQuickbooksImport(t.repos, book(accounts(), journal()), {
      mode: "opening_balances",
      openingBalanceDate: "2025-12-31",
    });
    expect(plan.mode).toBe("opening_balances");
    expect(plan.opening_balance_date).toBe("2025-12-31");
    expect(plan.not_importable).toEqual([]);
    expect(plan.already_imported).toEqual([]);
    expect(
      plan.new_transactions.map((x) => [
        x.key,
        x.date,
        x.description,
        x.lines.map((l) => [l.account_key, l.amount_cents]),
      ]),
    ).toEqual([
      [
        `ob:${k("Checking")}:2025-12-31`,
        "2025-12-31",
        "Opening balance from QuickBooks",
        [
          [k("Checking"), 120_000],
          ["system:opening_balances", -120_000],
        ],
      ],
      [
        `ob:${k("Visa")}:2025-12-31`,
        "2025-12-31",
        "Opening balance from QuickBooks",
        [
          [k("Visa"), -45_000],
          ["system:opening_balances", 45_000],
        ],
      ],
      [
        `ob:${k("Car Loan")}:2025-12-31`,
        "2025-12-31",
        "Opening balance from QuickBooks",
        [
          [k("Car Loan"), -1_000_000],
          ["system:opening_balances", 1_000_000],
        ],
      ],
    ]);
    expect(plan.new_transactions.map((x) => x.total_cents)).toEqual([120_000, 45_000, 1_000_000]);
  });

  it("commits opening balances against the opening-balances system account", async () => {
    const plan = await planQuickbooksImport(t.repos, book(accounts(), journal()), {
      mode: "opening_balances",
      openingBalanceDate: "2025-12-31",
    });
    const summary = await commitQuickbooksImport(t.repos, plan, {
      accountActions: { [k("Mystery")]: { action: "create", ledger_type: "ASSET", subtype: null } },
      duplicateActions: {},
    });
    expect(summary).toMatchObject({ accounts_created: 8, transactions_imported: 3 });
    const ob = await system("opening_balances");
    const balances = await t.repos.ledger.sumSplitsByAccount();
    const byId = new Map(balances.map((r) => [r.account_id, r.balance_cents]));
    expect(byId.get((await accountByName("Checking")).id)).toBe(120_000);
    expect(byId.get((await accountByName("Visa")).id)).toBe(-45_000);
    expect(byId.get((await accountByName("Car Loan")).id)).toBe(-1_000_000);
    expect(byId.get(ob.id)).toBe(-120_000 + 45_000 + 1_000_000);
    expect(byId.has((await accountByName("Mystery")).id)).toBe(false);
    expect((await accountByName("Visa")).subtype).toBe("credit_card");
    expect((await accountByName("Car Loan")).subtype).toBe("loan");
    expect(await t.db.select("SELECT mode FROM quickbooks_imports")).toEqual([
      { mode: "opening_balances" },
    ]);
  });

  it("requires a valid opening balance date", async () => {
    await expect(
      planQuickbooksImport(t.repos, book(accounts()), { mode: "opening_balances" }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      planQuickbooksImport(t.repos, book(accounts()), {
        mode: "opening_balances",
        openingBalanceDate: "2025-02-30",
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("rejects an opening balance whose account is retyped away from ASSET/LIABILITY", async () => {
    const plan = await planQuickbooksImport(
      t.repos,
      book([acct("Checking", "bank", { balance_cents: 100 })]),
      {
        mode: "opening_balances",
        openingBalanceDate: "2025-12-31",
      },
    );
    const before = await tableCounts();
    await expect(
      commitQuickbooksImport(t.repos, plan, {
        accountActions: {
          [k("Checking")]: { action: "create", ledger_type: "EXPENSE", subtype: null },
        },
        duplicateActions: {},
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await tableCounts()).toEqual(before);
  });

  it("detects an existing opening balance on a matched account as a possible duplicate", async () => {
    const checking = await existing("Checking", "ASSET", "bank");
    const ob = await system("opening_balances");
    const prior = await post("2025-12-30", [
      [checking.id, 100],
      [ob.id, -100],
    ]);
    const plan = await planQuickbooksImport(
      t.repos,
      book([acct("Checking", "bank", { balance_cents: 100 })]),
      {
        mode: "opening_balances",
        openingBalanceDate: "2025-12-31",
      },
    );
    expect(plan.new_transactions).toEqual([]);
    expect(plan.possible_duplicates.map((d) => d.existing_transaction_id)).toEqual([prior.id]);
  });
});

// ---------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------

describe("possible duplicates", () => {
  async function scenario(qbDates: string[], amount = -5_000) {
    const checking = await existing("Checking", "ASSET", "bank");
    const fuel = await existing("Fuel", "EXPENSE");
    const prior = await post(
      "2026-03-10",
      [
        [checking.id, -5_000],
        [fuel.id, 5_000],
      ],
      "Gas station",
    );
    const b = book(
      [acct("Checking", "bank"), acct("Auto", "expense")],
      qbDates.map((date, i) =>
        txn(
          `q${i}`,
          date,
          [
            ["Checking", amount],
            ["Auto", -amount],
          ],
          { name: "Shell" },
        ),
      ),
    );
    return { checking, fuel, prior, b };
  }

  it("lists a same-amount split on a matched account within the window (boundary included)", async () => {
    const { prior, b } = await scenario(["2026-03-13"]);
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    expect(accountPlan(plan, "Checking").action).toBe("match");
    expect(plan.new_transactions).toEqual([]);
    expect(plan.possible_duplicates).toHaveLength(1);
    expect(plan.possible_duplicates[0]).toMatchObject({
      existing_transaction_id: prior.id,
      existing_date: "2026-03-10",
      existing_memo: "Gas station",
    });
    expect(plan.possible_duplicates[0].reason).toContain("Checking");
    expect(plan.possible_duplicates[0].reason).toContain("2026-03-10");
    expect(plan.payees).toEqual([{ name: "Shell", action: "create", payee_id: null }]);
  });

  it("does not list a split outside the window", async () => {
    const { b } = await scenario(["2026-03-14"]);
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    expect(plan.possible_duplicates).toEqual([]);
    expect(plan.new_transactions.map((x) => x.key)).toEqual(["q0"]);
    const wide = await planQuickbooksImport(t.repos, b, {
      mode: "full_history",
      dateWindowDays: 4,
    });
    expect(wide.possible_duplicates).toHaveLength(1);
  });

  it("does not list a different amount", async () => {
    const { b } = await scenario(["2026-03-10"], -5_001);
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    expect(plan.possible_duplicates).toEqual([]);
  });

  it("offers each existing transaction to at most one QuickBooks transaction", async () => {
    const { prior, b } = await scenario(["2026-03-10", "2026-03-12"]);
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    expect(plan.possible_duplicates.map((d) => [d.txn.key, d.existing_transaction_id])).toEqual([
      ["q0", prior.id],
    ]);
    expect(plan.new_transactions.map((x) => x.key)).toEqual(["q1"]);
  });

  it("prefers the closest date, then the lowest existing transaction id", async () => {
    const { checking, fuel, b } = await scenario(["2026-03-12"]);
    const closer = await post("2026-03-11", [
      [checking.id, -5_000],
      [fuel.id, 5_000],
    ]);
    const tieLater = await post("2026-03-13", [
      [checking.id, -5_000],
      [fuel.id, 5_000],
    ]);
    expect(tieLater.id).toBeGreaterThan(closer.id);
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    expect(plan.possible_duplicates.map((d) => d.existing_transaction_id)).toEqual([closer.id]);
  });

  it("never flags transactions only on newly created accounts", async () => {
    const { b } = await scenario(["2026-03-10"]);
    const renamed = book(
      [acct("New Bank", "bank"), acct("Auto", "expense")],
      [
        txn("q0", "2026-03-10", [
          ["New Bank", -5_000],
          ["Auto", 5_000],
        ]),
      ],
    );
    void b;
    const plan = await planQuickbooksImport(t.repos, renamed, FULL);
    expect(accountPlan(plan, "New Bank").action).toBe("create");
    expect(plan.possible_duplicates).toEqual([]);
  });

  it("links a duplicate by default instead of importing it", async () => {
    const { prior, b } = await scenario(["2026-03-11"]);
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    const before = await tableCounts();
    const summary = await commitQuickbooksImport(t.repos, plan, NO_DECISIONS);
    expect(summary).toMatchObject({
      transactions_imported: 0,
      transactions_linked: 1,
      accounts_matched: 1,
      accounts_created: 1,
    });
    const after = await tableCounts();
    expect(after.transactions).toBe(before.transactions);
    expect(after.payees).toBe(before.payees);
    expect(
      await t.db.select("SELECT txn_key, transaction_id, linked FROM quickbooks_import_txns"),
    ).toEqual([{ txn_key: "q0", transaction_id: prior.id, linked: 1 }]);
  });

  it("imports a duplicate decided import", async () => {
    const { checking, b } = await scenario(["2026-03-11"]);
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    const decisions: QuickbooksDecisions = {
      accountActions: {},
      duplicateActions: { q0: "import" },
    };
    expect(summarizeQuickbooksImport(plan, decisions)).toMatchObject({
      transactions_imported: 1,
      transactions_linked: 0,
    });
    await commitQuickbooksImport(t.repos, plan, decisions);
    const [link] = await t.db.select<{ transaction_id: number; linked: number }>(
      "SELECT transaction_id, linked FROM quickbooks_import_txns WHERE txn_key = 'q0'",
    );
    expect(link.linked).toBe(0);
    const splits = await splitsOf(link.transaction_id);
    expect(splits.map((s) => [s.account_id, s.amount_cents])).toEqual([
      [checking.id, -5_000],
      [(await accountByName("Auto")).id, 5_000],
    ]);
    expect(await t.db.select("SELECT name FROM payees")).toEqual([{ name: "Shell" }]);
  });

  describe("when the matched account is no longer used", () => {
    async function switchedScenario() {
      const checking = await existing("Checking", "ASSET", "bank");
      const otherBank = await existing("Other Bank", "ASSET", "bank");
      const sales = await existing("Old Sales", "INCOME");
      const prior = await post(
        "2026-01-16",
        [
          [checking.id, 123_456],
          [sales.id, -123_456],
        ],
        "Cafe deposit",
      );
      const b = book(
        [acct("Checking", "bank"), acct("Owner Equity", "equity"), acct("Sales", "income")],
        [
          txn("q-open", "2026-01-02", [
            ["Checking", 1_200_000],
            ["Owner Equity", -1_200_000],
          ]),
          txn(
            "q-dep",
            "2026-01-15",
            [
              ["Checking", 123_456],
              ["Sales", -123_456],
            ],
            { txn_type: "Deposit" },
          ),
        ],
      );
      const plan = await planQuickbooksImport(t.repos, b, FULL);
      // Precondition: the duplicate was found on the matched Checking.
      expect(accountPlan(plan, "Checking")).toMatchObject({
        action: "match",
        ledger_account_id: checking.id,
      });
      expect(plan.possible_duplicates.map((d) => [d.txn.key, d.existing_transaction_id])).toEqual([
        ["q-dep", prior.id],
      ]);
      return { checking, otherBank, plan };
    }

    const CREATE_CHECKING: QuickbooksDecisions["accountActions"] = {
      [k("Checking")]: { action: "create", ledger_type: "ASSET", subtype: "bank" },
    };

    async function balanceOf(accountId: number): Promise<number> {
      const rows = await t.db.select<{ n: number }>(
        "SELECT COALESCE(SUM(amount_cents), 0) AS n FROM splits WHERE account_id = ?",
        [accountId],
      );
      return rows[0].n;
    }

    it("rejects linking it and writes nothing", async () => {
      const { otherBank, plan } = await switchedScenario();
      const attempts: QuickbooksDecisions[] = [
        { accountActions: CREATE_CHECKING, duplicateActions: { "q-dep": "link" } },
        // An absent duplicate decision defaults to link.
        { accountActions: CREATE_CHECKING, duplicateActions: {} },
        {
          accountActions: { [k("Checking")]: { action: "match", account_id: otherBank.id } },
          duplicateActions: { "q-dep": "link" },
        },
      ];
      for (const decisions of attempts) {
        const before = await tableCounts();
        const attempt = commitQuickbooksImport(t.repos, plan, decisions);
        await expect(attempt).rejects.toBeInstanceOf(ValidationError);
        await expect(attempt).rejects.toThrow(/2026-01-15 Deposit.*Choose Import/);
        expect(await tableCounts()).toEqual(before);
      }
    });

    it("imports it into the new account when decided import", async () => {
      const { checking, plan } = await switchedScenario();
      const summary = await commitQuickbooksImport(t.repos, plan, {
        accountActions: CREATE_CHECKING,
        duplicateActions: { "q-dep": "import" },
      });
      expect(summary).toMatchObject({ transactions_imported: 2, transactions_linked: 0 });
      const [link] = await t.db.select<{ account_id: number }>(
        "SELECT account_id FROM quickbooks_import_accounts WHERE qb_key = ?",
        [k("Checking")],
      );
      expect(link.account_id).not.toBe(checking.id);
      expect(await balanceOf(link.account_id)).toBe(1_323_456);
      expect(await balanceOf(checking.id)).toBe(123_456);
    });
  });
});

// ---------------------------------------------------------------------------
// Commit
// ---------------------------------------------------------------------------

describe("commit", () => {
  async function scenario() {
    const checking = await existing("Checking", "ASSET", "bank");
    const acme = await t.repos.payees.insert({ name: "Acme Hardware" });
    const b = book(
      [
        acct("Checking", "bank", { balance_cents: 0 }),
        acct("Utilities", "expense"),
        acct("Utilities:Power", "expense"),
        acct("Sales", "income"),
      ],
      [
        txn(
          "t1",
          "2026-04-01",
          [
            ["Checking", -12_345, "chk"],
            ["Utilities:Power", 10_000, "april"],
            ["Utilities", 2_345],
          ],
          { txn_type: "Check", num: "101", name: "ACME HARDWARE", memo: "paint" },
        ),
        txn(
          "t2",
          "2026-04-02",
          [
            ["Checking", 99_999],
            ["Sales", -99_999],
          ],
          { txn_type: "Deposit", name: "New Client" },
        ),
      ],
    );
    return { checking, acme, b };
  }

  it("writes exact splits, parents, payees and provenance rows", async () => {
    const { checking, acme, b } = await scenario();
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    const summary = await commitQuickbooksImport(t.repos, plan, NO_DECISIONS);
    expect(summary).toEqual({
      import_id: expect.any(Number),
      accounts_created: 3,
      accounts_matched: 1,
      transactions_imported: 2,
      transactions_linked: 0,
      transactions_already_imported: 0,
      not_importable: 0,
      unparsed: 0,
    });
    expect(summarizeQuickbooksImport(plan, NO_DECISIONS)).toEqual({ ...summary, import_id: null });

    const utilities = await accountByName("Utilities");
    const power = await accountByName("Power");
    const sales = await accountByName("Sales");
    expect(utilities.parent_id).toBe((await system("root_expense")).id);
    expect(power.parent_id).toBe(utilities.id);
    expect(sales.parent_id).toBe((await system("root_income")).id);

    const links = await t.db.select<{
      txn_key: string;
      transaction_id: number;
      linked: number;
      import_id: number;
    }>(
      "SELECT txn_key, transaction_id, linked, import_id FROM quickbooks_import_txns ORDER BY txn_key",
    );
    expect(links.map((l) => [l.txn_key, l.linked, l.import_id])).toEqual([
      ["t1", 0, summary.import_id],
      ["t2", 0, summary.import_id],
    ]);
    const t1 = await t.repos.ledger.getTransaction(links[0].transaction_id);
    expect(t1).toMatchObject({
      date: "2026-04-01",
      memo: "Check: paint",
      check_number: "101",
      source: "manual",
      payee_id: acme.id,
    });
    expect(await splitsOf(links[0].transaction_id)).toEqual([
      { account_id: checking.id, amount_cents: -12_345, memo: "chk", reconcile_state: "n" },
      { account_id: power.id, amount_cents: 10_000, memo: "april", reconcile_state: "n" },
      { account_id: utilities.id, amount_cents: 2_345, memo: null, reconcile_state: "n" },
    ]);
    const t2 = await t.repos.ledger.getTransaction(links[1].transaction_id);
    const newClient = await t.db.select<{ id: number }>(
      "SELECT id FROM payees WHERE name = 'New Client'",
    );
    expect(newClient).toHaveLength(1);
    expect(t2).toMatchObject({ memo: "Deposit", payee_id: newClient[0].id, source: "manual" });
    expect(await count("payees")).toBe(2);

    expect(
      await t.db.select(
        "SELECT qb_key, account_id, import_id FROM quickbooks_import_accounts ORDER BY qb_key",
      ),
    ).toEqual([
      { qb_key: k("Checking"), account_id: checking.id, import_id: summary.import_id },
      { qb_key: k("Sales"), account_id: sales.id, import_id: summary.import_id },
      { qb_key: k("Utilities"), account_id: utilities.id, import_id: summary.import_id },
      { qb_key: k("Utilities:Power"), account_id: power.id, import_id: summary.import_id },
    ]);
    expect(
      await t.db.select(
        "SELECT mode, file_names, accounts_created, accounts_matched, transactions_imported, transactions_linked FROM quickbooks_imports",
      ),
    ).toEqual([
      {
        mode: "full_history",
        file_names: JSON.stringify(["company.IIF"]),
        accounts_created: 3,
        accounts_matched: 1,
        transactions_imported: 2,
        transactions_linked: 0,
      },
    ]);
    // The matched account is not modified.
    expect(await t.repos.ledger.getAccount(checking.id)).toEqual(checking);
  });

  it("commits in one batch", async () => {
    const { b } = await scenario();
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    t.calls.length = 0;
    await commitQuickbooksImport(t.repos, plan, NO_DECISIONS);
    expect(t.calls.filter((c) => c.kind === "batch" || c.kind === "execute")).toHaveLength(1);
  });

  it("rolls everything back when the batch fails (atomicity)", async () => {
    const { b } = await scenario();
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    const before = await tableCounts();
    await expect(
      commitQuickbooksImport(t.repos, plan, NO_DECISIONS, { fail_after_statement_count: 3 }),
    ).rejects.toThrow();
    expect(await tableCounts()).toEqual(before);
    for (const failAt of [0, 1, 7, 12, 100]) {
      await expect(
        commitQuickbooksImport(t.repos, plan, NO_DECISIONS, { fail_after_statement_count: failAt }),
      ).rejects.toThrow();
      expect(await tableCounts()).toEqual(before);
    }
    // The same plan then commits cleanly.
    await commitQuickbooksImport(t.repos, plan, NO_DECISIONS);
    expect(await count("quickbooks_import_txns")).toBe(2);
  });

  it("re-plans idempotently after a commit", async () => {
    const { b } = await scenario();
    const dupAccount = await accountByName("Checking");
    const fuel = await existing("Fuel", "EXPENSE");
    await post("2026-04-03", [
      [dupAccount.id, -700],
      [fuel.id, 700],
    ]);
    b.transactions.push(
      txn("t3", "2026-04-03", [
        ["Checking", -700],
        ["Utilities", 700],
      ]),
    );
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    expect(plan.possible_duplicates.map((d) => d.txn.key)).toEqual(["t3"]);
    await commitQuickbooksImport(t.repos, plan, NO_DECISIONS);
    const counts = await tableCounts();

    const again = await planQuickbooksImport(t.repos, b, FULL);
    expect(again.new_transactions).toEqual([]);
    expect(again.possible_duplicates).toEqual([]);
    expect(again.already_imported.map((a) => a.key).sort()).toEqual(["t1", "t2", "t3"]);
    expect(again.accounts.map((a) => a.action)).toEqual([
      "already_imported",
      "already_imported",
      "already_imported",
      "already_imported",
    ]);
    expect(summarizeQuickbooksImport(again, NO_DECISIONS)).toMatchObject({
      accounts_created: 0,
      accounts_matched: 0,
      transactions_imported: 0,
      transactions_already_imported: 3,
    });
    await expect(commitQuickbooksImport(t.repos, again, NO_DECISIONS)).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await tableCounts()).toEqual(counts);
  });

  it("imports an accounts-only book with zero balances", async () => {
    const plan = await planQuickbooksImport(
      t.repos,
      book([acct("Checking", "bank", { balance_cents: 0 })]),
      { mode: "opening_balances", openingBalanceDate: "2026-01-01" },
    );
    expect(plan.new_transactions).toEqual([]);
    await expect(commitQuickbooksImport(t.repos, plan, NO_DECISIONS)).resolves.toMatchObject({
      accounts_created: 1,
    });
  });
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

describe("commit validation (nothing written)", () => {
  async function expectRejected(
    plan: QuickbooksPlan,
    decisions: QuickbooksDecisions,
    message?: RegExp,
  ): Promise<void> {
    const before = await tableCounts();
    const attempt = commitQuickbooksImport(t.repos, plan, decisions);
    await expect(attempt).rejects.toBeInstanceOf(ValidationError);
    if (message !== undefined) await expect(attempt).rejects.toThrow(message);
    expect(await tableCounts()).toEqual(before);
  }

  async function basicPlan(): Promise<QuickbooksPlan> {
    return planQuickbooksImport(
      t.repos,
      book(
        [acct("Checking", "bank"), acct("Supplies", "expense"), acct("POs", "non_posting")],
        [
          txn("t1", "2026-05-01", [
            ["Checking", -100],
            ["Supplies", 100],
          ]),
        ],
      ),
      FULL,
    );
  }

  it("rejects a decision naming a key that is not in the plan (out-of-place record)", async () => {
    const plan = await basicPlan();
    await expectRejected(
      plan,
      {
        accountActions: {
          [k("Not In Book")]: { action: "create", ledger_type: "ASSET", subtype: null },
        },
        duplicateActions: {},
      },
      /Not In Book|not in book/,
    );
    await expectRejected(
      plan,
      { accountActions: {}, duplicateActions: { nope: "import" } },
      /nope/,
    );
  });

  it("rejects a decision on a skipped account", async () => {
    const plan = await basicPlan();
    await expectRejected(plan, {
      accountActions: { [k("POs")]: { action: "create", ledger_type: "EXPENSE", subtype: null } },
      duplicateActions: {},
    });
  });

  it("rejects accounts to create without a type, naming them", async () => {
    const plan = await planQuickbooksImport(
      t.repos,
      book([acct("Mystery", "unknown"), acct("Riddle", "unknown"), acct("Checking", "bank")]),
      FULL,
    );
    await expectRejected(plan, NO_DECISIONS, /Mystery, Riddle/);
  });

  it("rejects a match to a missing account or one of another type", async () => {
    const plan = await basicPlan();
    const income = await existing("Sales", "INCOME");
    await expectRejected(plan, {
      accountActions: { [k("Checking")]: { action: "match", account_id: 999_999 } },
      duplicateActions: {},
    });
    await expectRejected(plan, {
      accountActions: { [k("Checking")]: { action: "match", account_id: income.id } },
      duplicateActions: {},
    });
  });

  it("rejects a subtype that is invalid for its type", async () => {
    const plan = await basicPlan();
    await expectRejected(
      plan,
      {
        accountActions: {
          [k("Supplies")]: { action: "create", ledger_type: "EXPENSE", subtype: "bank" },
        },
        duplicateActions: {},
      },
      /Subtype/,
    );
  });

  it("rejects an unbalanced transaction or one on a skipped account", async () => {
    const unbalanced = await basicPlan();
    unbalanced.new_transactions[0].lines[0].amount_cents = -99;
    await expectRejected(unbalanced, NO_DECISIONS, /unbalanced/);

    const onSkipped = await basicPlan();
    onSkipped.new_transactions[0].lines.push(
      { account_key: k("POs"), amount_cents: 5, memo: "" },
      { account_key: k("Supplies"), amount_cents: -5, memo: "" },
    );
    await expectRejected(onSkipped, NO_DECISIONS, /skipped/);
  });

  it("rejects a commit with nothing to import", async () => {
    const plan = await planQuickbooksImport(t.repos, book([acct("POs", "non_posting")]), FULL);
    await expectRejected(plan, NO_DECISIONS, /nothing to import/i);
  });
});

// ---------------------------------------------------------------------------
// Repository chunking
// ---------------------------------------------------------------------------

describe("repository list lookups", () => {
  it("queries txn links and splits in chunks of at most 500 values", async () => {
    t.calls.length = 0;
    const keys = Array.from({ length: 1_001 }, (_, i) => `key-${i}`);
    await t.repos.quickbooks.listTxnLinks(keys);
    expect(t.calls.filter((c) => c.sql.includes("FROM quickbooks_import_txns"))).toHaveLength(3);

    t.calls.length = 0;
    const checking = await existing("Checking", "ASSET", "bank");
    const fuel = await existing("Fuel", "EXPENSE");
    const prior = await post("2026-06-01", [
      [checking.id, -100],
      [fuel.id, 100],
    ]);
    t.calls.length = 0;
    const ids = [...Array.from({ length: 500 }, (_, i) => 100_000 + i), checking.id];
    const splits = await t.repos.quickbooks.listSplitsInRange(ids, "2026-05-01", "2026-06-30");
    expect(t.calls.filter((c) => c.sql.includes("FROM splits s"))).toHaveLength(2);
    expect(splits).toEqual([
      {
        transaction_id: prior.id,
        account_id: checking.id,
        date: "2026-06-01",
        amount_cents: -100,
        memo: null,
        check_number: null,
      },
    ]);
  });
});

describe("check numbers (R4 non-matching cases)", () => {
  async function descriptions(txns: QuickbooksTransaction[]) {
    const b = book([acct("Checking", "bank"), acct("Utilities", "expense")], txns);
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    return plan.new_transactions.map((x) => [x.description, x.check_number ?? null]);
  }
  const lines: [string, number][] = [
    ["Checking", -500],
    ["Utilities", 500],
  ];

  it("keeps the number in the description for other types, non-digit numbers and long numbers", async () => {
    expect(
      await descriptions([
        txn("a", "2026-04-01", lines, { txn_type: "Deposit", num: "55" }),
        txn("b", "2026-04-02", lines, { txn_type: "Check", num: "A12" }),
        txn("c", "2026-04-03", lines, { txn_type: "Check", num: "1".repeat(21) }),
        txn("d", "2026-04-04", lines, { txn_type: "Invoice", num: "1042", memo: "m" }),
      ]),
    ).toEqual([
      ["Deposit #55", null],
      ["Check #A12", null],
      [`Check #${"1".repeat(21)}`, null],
      ["Invoice #1042: m", null],
    ]);
  });

  it("moves the number of every check type to the column, case-insensitively", async () => {
    const types = ["CHECK", "bill payment (check)", "Bill Pmt -Check", "BILLPMT", "paycheck"];
    const out = await descriptions(
      types.map((txn_type, i) =>
        txn(`t${i}`, `2026-04-0${i + 1}`, lines, { txn_type, num: `${100 + i}` }),
      ),
    );
    expect(out).toEqual(types.map((type, i) => [type, `${100 + i}`]));
  });
});

describe("re-import after migration 25 (version 24 book)", () => {
  it("finds a check imported as `Check #101: paint` by its key, with no new row", async () => {
    t.close();
    // Raw SQL: the version 24 schema predates the code's column lists.
    t = openTestDb({ upToVersion: 24 });
    const root = (role: string) => `(SELECT id FROM accounts WHERE system_role = '${role}')`;
    await t.db.execute(
      `INSERT INTO accounts (id, name, type, subtype, parent_id) VALUES
       (101, 'Checking', 'ASSET', 'bank', ${root("root_asset")}),
       (103, 'Utilities', 'EXPENSE', NULL, ${root("root_expense")})`,
    );
    await t.db.execute(
      "INSERT INTO quickbooks_imports (id, mode, file_names) VALUES (1, 'full_history', '[]')",
    );
    await t.db.execute(
      `INSERT INTO quickbooks_import_accounts (qb_key, account_id, import_id) VALUES
       ('${k("Checking")}', 101, 1), ('${k("Utilities")}', 103, 1)`,
    );
    await t.db.execute(
      "INSERT INTO transactions (id, date, memo, source) VALUES (1, '2026-04-01', 'Check #101: paint', 'manual')",
    );
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (1, 103, 1234), (1, 101, -1234)",
    );
    await t.db.execute(
      "INSERT INTO quickbooks_import_txns (txn_key, transaction_id, import_id, linked) VALUES ('t1', 1, 1, 0)",
    );
    t.applyRemainingMigrations();
    const [migrated] = await t.db.select<{ memo: string | null; check_number: string | null }>(
      "SELECT memo, check_number FROM transactions WHERE id = 1",
    );
    expect(migrated).toEqual({ memo: "Check: paint", check_number: "101" });

    const b = book(
      [acct("Checking", "bank"), acct("Utilities", "expense")],
      [
        txn(
          "t1",
          "2026-04-01",
          [
            ["Checking", -1234],
            ["Utilities", 1234],
          ],
          { txn_type: "Check", num: "101", memo: "paint" },
        ),
      ],
    );
    const before = await tableCounts();
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    expect(plan.new_transactions).toEqual([]);
    expect(plan.possible_duplicates).toEqual([]);
    expect(plan.already_imported.map((a) => a.key)).toEqual(["t1"]);
    expect(await tableCounts()).toEqual(before);
  });
});

describe("check numbers in review texts", () => {
  it("keeps the number in the description of a check that cannot be imported", async () => {
    const b = book(
      [acct("Checking", "bank"), acct("Utilities", "expense")],
      [
        txn(
          "bad",
          "2026-04-01",
          [
            ["Checking", -500],
            ["Utilities", 400],
          ],
          { txn_type: "Check", num: "777", memo: "paint" },
        ),
      ],
    );
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    expect(plan.not_importable.map((n) => n.description)).toEqual(["Check #777: paint"]);
  });

  it("gives the stored check number of the existing side of a possible duplicate", async () => {
    const checking = await existing("Checking", "ASSET", "bank");
    const fuel = await existing("Fuel", "EXPENSE");
    await t.repos.ledger.insertTransaction({
      date: "2026-03-10",
      memo: "Gas station",
      check_number: "9001",
      splits: [
        { account_id: checking.id, amount_cents: -5_000 },
        { account_id: fuel.id, amount_cents: 5_000 },
      ],
    });
    const b = book(
      [acct("Checking", "bank"), acct("Auto", "expense")],
      [
        txn("q0", "2026-03-11", [
          ["Checking", -5_000],
          ["Auto", 5_000],
        ]),
      ],
    );
    const plan = await planQuickbooksImport(t.repos, b, FULL);
    expect(plan.possible_duplicates.map((d) => d.existing_check_number)).toEqual(["9001"]);
  });
});
