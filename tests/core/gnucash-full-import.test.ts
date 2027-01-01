/**
 * Full GnuCash import core (goal gnucash-full-import, task 04): plan + atomic
 * commit over the ledger. Every GnucashBook here is hand-built placeholder data;
 * the database is in-memory.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FullImportConflictError,
  ValidationError,
  bookCurrencyOf,
  GNUCASH_EXTENSIONS,
  gnucashInvestmentFiles,
  commitFullGnucashImport,
  planFullGnucashImport,
  summarizeFullImport,
  type BatchStatement,
  type FullImportPlan,
  type GnucashBook,
  type GnucashBookAccount,
  type GnucashBookSplit,
  type GnucashBookTransaction,
  type GnucashSkippedItem,
  type LedgerAccount,
} from "../../src/core";
import { brokerageCashTransactions } from "../../src/core/gnucash-full-import";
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

const ROOT = "root-guid";

/** Guid of the account at `path` (see {@link acct}). */
function g(path: string): string {
  return `g-${path}`;
}

function acct(
  path: string,
  type: string,
  extra: Partial<GnucashBookAccount> = {},
): GnucashBookAccount {
  const segments = path.split(":");
  return {
    guid: g(path),
    name: segments[segments.length - 1],
    account_type: type,
    parent_guid: segments.length === 1 ? ROOT : g(segments.slice(0, -1).join(":")),
    placeholder: false,
    hidden: false,
    description: "",
    commodity_namespace: "CURRENCY",
    commodity_mnemonic: "USD",
    commodity_fraction: 100,
    full_path: path,
    ...extra,
  };
}

let splitCounter = 0;

function sp(path: string, cents: number, extra: Partial<GnucashBookSplit> = {}): GnucashBookSplit {
  splitCounter += 1;
  return {
    split_guid: `s-${splitCounter}`,
    account_guid: g(path),
    memo: "",
    action: "",
    value_cents: cents,
    reconcile_state: "n",
    ...extra,
  };
}

function txn(
  guid: string,
  date: string,
  description: string,
  splits: GnucashBookSplit[],
  extra: Partial<GnucashBookTransaction> = {},
): GnucashBookTransaction {
  return {
    txn_guid: guid,
    post_date: date,
    num: "",
    description,
    currency_mnemonic: "USD",
    splits,
    ...extra,
  };
}

function book(
  accounts: GnucashBookAccount[],
  transactions: GnucashBookTransaction[] = [],
  skipped: GnucashSkippedItem[] = [],
): GnucashBook {
  const root: GnucashBookAccount = {
    guid: ROOT,
    name: "Root Account",
    account_type: "ROOT",
    parent_guid: null,
    placeholder: false,
    hidden: false,
    description: "",
    commodity_namespace: "",
    commodity_mnemonic: "",
    commodity_fraction: 0,
    full_path: "",
  };
  return {
    format: "sqlite",
    root_guid: ROOT,
    accounts: [root, ...accounts],
    transactions,
    skipped,
    counts: {
      accounts: accounts.length + 1,
      transactions: transactions.length,
      prices: 0,
      scheduled_transactions: 0,
      budgets: 0,
    },
  };
}

// ---------------------------------------------------------------------------
// Ledger-side helpers
// ---------------------------------------------------------------------------

async function systemAccount(role: Parameters<typeof t.repos.ledger.getSystemAccount>[0]) {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

async function finAccount(
  name: string,
  kind: "checking" | "credit" | "savings" = "checking",
  last4?: string,
) {
  return t.repos.accounts.insert({ name, kind, last4: last4 ?? null });
}

async function count(table: string): Promise<number> {
  const [row] = await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return row.n;
}

async function tableCounts() {
  return {
    accounts: await count("accounts"),
    payees: await count("payees"),
    transactions: await count("transactions"),
    splits: await count("splits"),
    links: await count("gnucash_import_links"),
  };
}

function accountPlan(plan: FullImportPlan, path: string) {
  const found = plan.accounts.find((account) => account.guid === g(path));
  if (found === undefined) throw new Error(`no plan for ${path}`);
  return found;
}

async function ledgerAccountByGuid(guid: string): Promise<LedgerAccount> {
  const found = (await t.repos.ledger.listAccounts()).find((a) => a.gnucash_guid === guid);
  if (found === undefined) throw new Error(`no ledger account for ${guid}`);
  return found;
}

/** Allow every overlap to be linked (the default). */
const NO_DECISIONS = { overlapActions: {} };

/** Capture every `db.batch` call (statement lists) while still running it. */
function spyOnBatch(): BatchStatement[][] {
  const calls: BatchStatement[][] = [];
  const original = t.db.batch.bind(t.db);
  t.db.batch = async (statements) => {
    calls.push(statements);
    return original(statements);
  };
  return calls;
}

// ---------------------------------------------------------------------------
// R1 — type map
// ---------------------------------------------------------------------------

describe("R1 account type map", () => {
  it("maps every GnuCash type and skips unsupported ones with a not_imported entry", async () => {
    const plan = await planFullGnucashImport(
      t.repos,
      book([
        acct("Asset", "ASSET"),
        acct("Bank", "BANK"),
        acct("Cash", "CASH"),
        acct("Credit", "CREDIT"),
        acct("Eq", "EQUITY"),
        acct("Exp", "EXPENSE"),
        acct("Inc", "INCOME"),
        acct("Liab", "LIABILITY"),
        acct("Pay", "PAYABLE"),
        acct("Recv", "RECEIVABLE"),
        acct("Shares", "STOCK", { commodity_namespace: "NASDAQ", commodity_mnemonic: "ZZZ" }),
        acct("Fund", "MUTUAL"),
        acct("Trade", "TRADING"),
      ]),
    );
    const expected: Record<string, [string, string | null]> = {
      Asset: ["ASSET", null],
      Bank: ["ASSET", "bank"],
      Cash: ["ASSET", "cash"],
      Credit: ["LIABILITY", "credit_card"],
      Eq: ["EQUITY", null],
      Exp: ["EXPENSE", null],
      Inc: ["INCOME", null],
      Liab: ["LIABILITY", null],
      Pay: ["LIABILITY", null],
      Recv: ["ASSET", null],
    };
    for (const [path, [type, subtype]] of Object.entries(expected)) {
      const entry = accountPlan(plan, path);
      expect([entry.action, entry.ledger_type, entry.subtype]).toEqual(["create", type, subtype]);
    }
    const investmentReason =
      "investment account — import it from the Import page with Investments (needs the Investments module)";
    for (const [path, reason] of [
      ["Shares", investmentReason],
      ["Fund", investmentReason],
      ["Trade", "unsupported account type TRADING"],
    ]) {
      const entry = accountPlan(plan, path);
      expect(entry.action).toBe("skip");
      expect(entry.reason).toBe(reason);
      expect(plan.not_imported).toContainEqual({
        kind: "account",
        guid: g(path),
        label: path,
        reason,
      });
    }
    // ROOT is not planned at all.
    expect(plan.accounts).toHaveLength(13);
  });
});

// ---------------------------------------------------------------------------
// R2 — book currency
// ---------------------------------------------------------------------------

describe("R2 book currency", () => {
  it("skips accounts outside the most frequent currency or outside the CURRENCY namespace", async () => {
    const plan = await planFullGnucashImport(
      t.repos,
      book([
        acct("A", "BANK"),
        acct("B", "BANK"),
        acct("Euro", "BANK", { commodity_mnemonic: "EUR" }),
        acct("Odd", "BANK", { commodity_namespace: "NASDAQ", commodity_mnemonic: "ZZZ" }),
      ]),
    );
    expect(accountPlan(plan, "A").action).toBe("create");
    expect(accountPlan(plan, "Euro")).toMatchObject({
      action: "skip",
      reason: "commodity CURRENCY:EUR not supported",
    });
    expect(accountPlan(plan, "Odd")).toMatchObject({
      action: "skip",
      reason: "commodity NASDAQ:ZZZ not supported",
    });
    expect(plan.not_imported.map((entry) => entry.guid)).toEqual(
      expect.arrayContaining([g("Euro"), g("Odd")]),
    );
  });

  it("breaks a frequency tie alphabetically", async () => {
    const plan = await planFullGnucashImport(
      t.repos,
      book([acct("Usd", "BANK"), acct("Eur", "BANK", { commodity_mnemonic: "EUR" })]),
    );
    expect(accountPlan(plan, "Eur").action).toBe("create");
    expect(accountPlan(plan, "Usd")).toMatchObject({
      action: "skip",
      reason: "commodity CURRENCY:USD not supported",
    });
  });
});

// ---------------------------------------------------------------------------
// R3 — reuse, conflict, system account
// ---------------------------------------------------------------------------

describe("R3 reuse", () => {
  it("reuses a non-system account holding the guid and does not modify it", async () => {
    const root = await systemAccount("root_asset");
    const existing = await t.repos.ledger.insertAccount({
      name: "Old Checking",
      type: "ASSET",
      subtype: "savings",
      parent_id: root.id,
      gnucash_guid: g("Checking"),
    });
    const before = await t.repos.ledger.listAccounts();
    const plan = await planFullGnucashImport(t.repos, book([acct("Checking", "BANK")]));
    expect(accountPlan(plan, "Checking")).toMatchObject({
      action: "reuse",
      ledger_account_id: existing.id,
    });
    expect(await t.repos.ledger.listAccounts()).toEqual(before);
  });

  it("throws FullImportConflictError naming the guid and ids when two accounts hold it", async () => {
    const root = await systemAccount("root_asset");
    const first = await t.repos.ledger.insertAccount({
      name: "One",
      type: "ASSET",
      parent_id: root.id,
      gnucash_guid: g("Checking"),
    });
    const second = await t.repos.ledger.insertAccount({
      name: "Two",
      type: "ASSET",
      parent_id: root.id,
      gnucash_guid: g("Checking"),
    });
    const attempt = planFullGnucashImport(t.repos, book([acct("Checking", "BANK")]));
    await expect(attempt).rejects.toBeInstanceOf(FullImportConflictError);
    await expect(attempt).rejects.toThrow(
      new RegExp(`${g("Checking")}.*${first.id}.*${second.id}`),
    );
  });

  it("also conflicts when a system account holds the guid next to another account", async () => {
    const root = await systemAccount("root_asset");
    await t.repos.ledger.insertAccount({
      name: "Other",
      type: "ASSET",
      parent_id: root.id,
      gnucash_guid: g("Checking"),
    });
    await t.db.execute(
      "UPDATE accounts SET gnucash_guid = ? WHERE system_role = 'opening_balances'",
      [g("Checking")],
    );
    await expect(
      planFullGnucashImport(t.repos, book([acct("Checking", "BANK")])),
    ).rejects.toBeInstanceOf(FullImportConflictError);
  });

  it("maps onto a system account that alone holds the guid, and a re-run stays idempotent", async () => {
    const opening = await systemAccount("opening_balances");
    await t.db.execute("UPDATE accounts SET gnucash_guid = ? WHERE id = ?", [g("Eq"), opening.id]);
    const b = book(
      [acct("Eq", "EQUITY"), acct("Bank", "BANK")],
      [txn("t1", "2024-01-05", "Opening", [sp("Bank", 10000), sp("Eq", -10000)])],
    );
    const plan = await planFullGnucashImport(t.repos, b);
    expect(accountPlan(plan, "Eq")).toMatchObject({ action: "map", ledger_account_id: opening.id });
    const before = await count("accounts");
    await commitFullGnucashImport(t.repos, b, NO_DECISIONS);
    expect(await count("accounts")).toBe(before + 1); // Bank only; no second account for the guid
    const again = await planFullGnucashImport(t.repos, b);
    expect(accountPlan(again, "Eq")).toMatchObject({
      action: "map",
      ledger_account_id: opening.id,
    });
  });
});

// ---------------------------------------------------------------------------
// R3b — map to system
// ---------------------------------------------------------------------------

describe("R3b map to system accounts", () => {
  const tree = () => [
    acct("Assets", "ASSET", { placeholder: true }),
    acct("Assets:Checking", "BANK"),
    acct("Equity", "EQUITY", { placeholder: true }),
    acct("Equity:opening balances", "EQUITY"),
    acct("Expenses", "EXPENSE", { placeholder: true }),
    acct("Expenses:Groceries", "EXPENSE"),
  ];

  it("maps top-level placeholders to the system roots and Opening Balances case-insensitively", async () => {
    const plan = await planFullGnucashImport(t.repos, book(tree()));
    const roots = {
      Assets: "root_asset",
      Equity: "root_equity",
      Expenses: "root_expense",
    } as const;
    for (const [path, role] of Object.entries(roots)) {
      const system = await systemAccount(role);
      expect(accountPlan(plan, path)).toMatchObject({
        action: "map",
        ledger_account_id: system.id,
      });
    }
    const opening = await systemAccount("opening_balances");
    expect(accountPlan(plan, "Equity:opening balances")).toMatchObject({
      action: "map",
      ledger_account_id: opening.id,
    });
    // Children of a mapped folder keep it as their parent and are not re-parented.
    expect(accountPlan(plan, "Assets:Checking")).toMatchObject({
      action: "create",
      parent_guid: g("Assets"),
      reparented: false,
    });
  });

  it("creates the children under the system root (no 'Assets > Assets')", async () => {
    const b = book(tree(), [
      txn("t1", "2024-02-01", "Shop", [
        sp("Assets:Checking", -2500),
        sp("Expenses:Groceries", 2500),
      ]),
    ]);
    await commitFullGnucashImport(t.repos, b, NO_DECISIONS);
    const rootAsset = await systemAccount("root_asset");
    const checking = await ledgerAccountByGuid(g("Assets:Checking"));
    expect(checking.parent_id).toBe(rootAsset.id);
    expect(
      await t.db.select("SELECT 1 FROM accounts WHERE name = 'Assets' AND system_role IS NULL"),
    ).toEqual([]);
  });

  it("lets R3 reuse win over R3b", async () => {
    const root = await systemAccount("root_asset");
    const folder = await t.repos.ledger.insertAccount({
      name: "My Assets",
      type: "ASSET",
      parent_id: root.id,
      placeholder: true,
      gnucash_guid: g("Assets"),
    });
    const plan = await planFullGnucashImport(t.repos, book(tree()));
    expect(accountPlan(plan, "Assets")).toMatchObject({
      action: "reuse",
      ledger_account_id: folder.id,
    });
  });
});

// ---------------------------------------------------------------------------
// R3c — account matching
// ---------------------------------------------------------------------------

describe("R3c account matching", () => {
  it("suggests a match by name, for accounts and expense categories", async () => {
    const checking = await finAccount("Checking");
    const groceries = await t.repos.categories.insert({ name: "Groceries" });
    const plan = await planFullGnucashImport(
      t.repos,
      book([acct("Checking", "BANK"), acct("Groceries", "EXPENSE")]),
    );
    const account = accountPlan(plan, "Checking");
    expect(account.action).toBe("match");
    expect(account.ledger_account_id).toBe(checking.id);
    expect(account.match).toMatchObject({
      account_id: checking.id,
      account_name: "Checking",
      source: "suggested",
    });
    expect(account.match?.reason).toMatch(/Name match/);
    expect(account.match_candidates).toEqual([
      { account_id: checking.id, name: "Checking", archived: false, last4: null },
    ]);
    expect(accountPlan(plan, "Groceries")).toMatchObject({
      action: "match",
      ledger_account_id: groceries.id,
    });
  });

  it("suggests a match by last-4", async () => {
    const card = await finAccount("Primary Card", "credit", "4321");
    const plan = await planFullGnucashImport(t.repos, book([acct("Visa 4321", "CREDIT")]));
    const entry = accountPlan(plan, "Visa 4321");
    expect(entry.ledger_account_id).toBe(card.id);
    expect(entry.match?.reason).toMatch(/Last4/);
    expect(entry.ledger_type).toBe("LIABILITY");
  });

  it("honours a chosen override and a create override, and reports the source", async () => {
    const checking = await finAccount("Checking");
    const other = await finAccount("Other Bank");
    const b = book([acct("Checking", "BANK")]);
    const chosen = await planFullGnucashImport(t.repos, b, {
      accountMatches: { [g("Checking")]: other.id },
    });
    expect(accountPlan(chosen, "Checking")).toMatchObject({
      action: "match",
      ledger_account_id: other.id,
      match: { account_id: other.id, source: "chosen" },
    });
    const created = await planFullGnucashImport(t.repos, b, {
      accountMatches: { [g("Checking")]: "create" },
    });
    expect(accountPlan(created, "Checking")).toMatchObject({ action: "create", match: null });
    // Candidates still list the unmatched account.
    expect(accountPlan(created, "Checking").match_candidates.map((c) => c.account_id)).toContain(
      checking.id,
    );
  });

  it("rejects a chosen id that is not a candidate (unknown, wrong type, already linked)", async () => {
    const card = await finAccount("A Card", "credit");
    const root = await systemAccount("root_asset");
    const linked = await t.repos.ledger.insertAccount({
      name: "Linked",
      type: "ASSET",
      parent_id: root.id,
      gnucash_guid: "elsewhere",
    });
    const b = book([acct("Checking", "BANK")]);
    for (const bad of [999_999, card.id, linked.id]) {
      const attempt = planFullGnucashImport(t.repos, b, {
        accountMatches: { [g("Checking")]: bad },
      });
      await expect(attempt).rejects.toBeInstanceOf(ValidationError);
      await expect(attempt).rejects.toThrow(g("Checking"));
    }
  });

  it("lets one fin-app account be matched by at most one GnuCash account", async () => {
    const shared = await finAccount("Shared");
    const b = book([acct("A", "BANK"), acct("B", "BANK")]);
    await expect(
      planFullGnucashImport(t.repos, b, {
        accountMatches: { [g("A")]: shared.id, [g("B")]: shared.id },
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("gives a guid with several suggestions the lowest fin-app id", async () => {
    const first = await finAccount("Checking");
    const second = await finAccount("Checking");
    expect(first.id).toBeLessThan(second.id);
    const plan = await planFullGnucashImport(t.repos, book([acct("Checking", "BANK")]));
    expect(accountPlan(plan, "Checking").ledger_account_id).toBe(first.id);
  });

  it("drops a suggestion whose fin-app account an explicit choice already claimed", async () => {
    const checking = await finAccount("Checking");
    const plan = await planFullGnucashImport(
      t.repos,
      book([acct("Checking", "BANK"), acct("Elsewhere", "BANK")]),
      { accountMatches: { [g("Elsewhere")]: checking.id } },
    );
    expect(accountPlan(plan, "Elsewhere")).toMatchObject({
      action: "match",
      ledger_account_id: checking.id,
    });
    expect(accountPlan(plan, "Checking")).toMatchObject({ action: "create", match: null });
  });

  it("applies suggestions in full_path order when two guids want the same account", async () => {
    // One fin account "Checking"; GnuCash has two BANK accounts named Checking.
    const fin = await finAccount("Checking");
    const plan = await planFullGnucashImport(
      t.repos,
      book([acct("A:Checking", "BANK"), acct("B:Checking", "BANK")]),
    );
    const matched = plan.accounts.filter((a) => a.action === "match");
    expect(matched).toHaveLength(1);
    expect(matched[0].ledger_account_id).toBe(fin.id);
    expect(matched[0].full_path).toBe("A:Checking");
  });

  it("gives a skipped (EUR) account no candidates and never matches it", async () => {
    await finAccount("Euro Account");
    const plan = await planFullGnucashImport(
      t.repos,
      book([
        acct("Usd 1", "BANK"),
        acct("Usd 2", "BANK"),
        acct("Euro Account", "BANK", { commodity_mnemonic: "EUR" }),
      ]),
    );
    expect(accountPlan(plan, "Euro Account")).toMatchObject({
      action: "skip",
      match_candidates: [],
    });
  });

  it("lists archived accounts as labelled candidates but never suggests them; an explicit choice matches", async () => {
    const old = await finAccount("Checking", "checking", "4417");
    await t.repos.accounts.archive(old.id);
    const live = await finAccount("Other");
    const b = book([acct("Checking 4417", "BANK")]);
    const plan = await planFullGnucashImport(t.repos, b);
    const entry = accountPlan(plan, "Checking 4417");
    expect(entry.action).toBe("create");
    expect(entry.match).toBeNull();
    expect(entry.match_candidates).toEqual([
      { account_id: live.id, name: "Other", archived: false, last4: null },
      { account_id: old.id, name: "Checking", archived: true, last4: "4417" },
    ]);
    const named = await planFullGnucashImport(t.repos, book([acct("Checking", "BANK")]));
    expect(accountPlan(named, "Checking")).toMatchObject({ action: "create", match: null });
    const chosen = await planFullGnucashImport(t.repos, b, {
      accountMatches: { [g("Checking 4417")]: old.id },
    });
    expect(accountPlan(chosen, "Checking 4417")).toMatchObject({
      action: "match",
      ledger_account_id: old.id,
    });
    expect(accountPlan(chosen, "Checking 4417").match?.source).toBe("chosen");
  });

  it("an explicitly matched archived account makes its payments overlaps; Create new leaves the bill new", async () => {
    const visa = await finAccount("Old Visa", "credit", "4417");
    const groceries = await t.repos.categories.insert({ name: "Groceries" });
    const acme = await t.repos.payees.insert({ name: "Acme Market" });
    await t.repos.payments.insert({
      payee_id: acme.id,
      account_id: visa.id,
      category_id: groceries.id,
      date: "2024-03-10",
      amount_cents: 2500,
      source: "manual",
    });
    await t.repos.accounts.archive(visa.id);
    const b = book(
      [acct("Visa 4417", "CREDIT"), acct("Groceries", "EXPENSE")],
      [txn("t1", "2024-03-12", "Acme Market", [sp("Visa 4417", -2500), sp("Groceries", 2500)])],
    );
    const matched = await planFullGnucashImport(t.repos, b, {
      accountMatches: { [g("Visa 4417")]: visa.id },
    });
    expect(matched.overlaps).toHaveLength(1);
    expect(matched.overlaps[0]).toMatchObject({ funding_account_id: visa.id, amount_cents: 2500 });
    const created = await planFullGnucashImport(t.repos, b, {
      accountMatches: { [g("Visa 4417")]: "create" },
    });
    expect(created.overlaps).toHaveLength(0);
  });

  it("excludes system, placeholder, already-linked and wrong-type accounts from candidates", async () => {
    const good = await finAccount("Good");
    await finAccount("Card", "credit");
    const root = await systemAccount("root_asset");
    await t.repos.ledger.insertAccount({
      name: "Folder",
      type: "ASSET",
      parent_id: root.id,
      placeholder: true,
    });
    await t.repos.ledger.insertAccount({
      name: "Linked",
      type: "ASSET",
      parent_id: root.id,
      gnucash_guid: "elsewhere",
    });
    const plan = await planFullGnucashImport(t.repos, book([acct("Zed", "BANK")]));
    expect(accountPlan(plan, "Zed").match_candidates).toEqual([
      { account_id: good.id, name: "Good", archived: false, last4: null },
    ]);
  });

  it("sets gnucash_guid on matched accounts at commit and detects an overlap on a matched funding account", async () => {
    const checking = await finAccount("Checking");
    const groceries = await t.repos.categories.insert({ name: "Groceries" });
    const acme = await t.repos.payees.insert({ name: "Acme Market" });
    const existing = await t.repos.payments.insert({
      payee_id: acme.id,
      account_id: checking.id,
      category_id: groceries.id,
      date: "2024-03-10",
      amount_cents: 2500,
      source: "manual",
    });
    const b = book(
      [acct("Checking", "BANK"), acct("Groceries", "EXPENSE")],
      [txn("t1", "2024-03-12", "Acme Market", [sp("Checking", -2500), sp("Groceries", 2500)])],
    );
    const plan = await planFullGnucashImport(t.repos, b);
    expect(plan.overlaps).toHaveLength(1);
    expect(plan.overlaps[0]).toMatchObject({
      existing_transaction_id: existing.id,
      funding_account_id: checking.id,
      amount_cents: 2500,
    });
    const before = await count("accounts");
    const result = await commitFullGnucashImport(t.repos, b, NO_DECISIONS);
    expect(result).toMatchObject({ accounts_created: 0, accounts_linked: 2, links_created: 1 });
    expect(await count("accounts")).toBe(before);
    expect((await ledgerAccountByGuid(g("Checking"))).id).toBe(checking.id);
    expect((await ledgerAccountByGuid(g("Groceries"))).id).toBe(groceries.id);
  });
});

// ---------------------------------------------------------------------------
// R4 — parents
// ---------------------------------------------------------------------------

describe("R4 parents", () => {
  it("re-parents across ledger types and skipped ancestors, and orders parents first in the commit", async () => {
    const b = book(
      [
        acct("Expenses", "EXPENSE", { placeholder: true }),
        acct("Expenses:Wallet", "CASH"), // ASSET under an EXPENSE parent
        acct("Assets", "ASSET", { placeholder: true }),
        acct("Assets:Shares", "STOCK", {
          commodity_namespace: "NASDAQ",
          commodity_mnemonic: "ZZZ",
        }),
        acct("Assets:Shares:Bank", "BANK"),
        acct("Top", "BANK"),
        acct("Top:Sub", "BANK", { placeholder: true }),
        acct("Top:Sub:Leaf", "BANK"),
      ],
      [txn("t1", "2024-01-02", "x", [sp("Top:Sub:Leaf", 100), sp("Expenses:Wallet", -100)])],
    );
    const plan = await planFullGnucashImport(t.repos, b);
    const rootAsset = await systemAccount("root_asset");
    expect(accountPlan(plan, "Expenses:Wallet")).toMatchObject({
      parent_guid: null,
      reparented: true,
    });
    expect(accountPlan(plan, "Assets:Shares:Bank")).toMatchObject({
      parent_guid: g("Assets"),
      reparented: true,
    });
    expect(accountPlan(plan, "Top")).toMatchObject({ parent_guid: null, reparented: false });
    expect(accountPlan(plan, "Top:Sub:Leaf")).toMatchObject({
      parent_guid: g("Top:Sub"),
      reparented: false,
    });
    await commitFullGnucashImport(t.repos, b, NO_DECISIONS);
    const wallet = await ledgerAccountByGuid(g("Expenses:Wallet"));
    expect(wallet.parent_id).toBe(rootAsset.id);
    const leaf = await ledgerAccountByGuid(g("Top:Sub:Leaf"));
    const sub = await ledgerAccountByGuid(g("Top:Sub"));
    const top = await ledgerAccountByGuid(g("Top"));
    expect(leaf.parent_id).toBe(sub.id);
    expect(sub.parent_id).toBe(top.id);
  });
});

// ---------------------------------------------------------------------------
// R5 — archived / placeholder
// ---------------------------------------------------------------------------

describe("R5 archived and placeholder", () => {
  it("imports hidden accounts archived and creates a placeholder carrying splits as a normal account", async () => {
    const b = book(
      [
        acct("Expenses", "EXPENSE", { placeholder: true }),
        acct("Expenses:Hidden", "EXPENSE", { hidden: true }),
        acct("Expenses:Folder", "EXPENSE", { placeholder: true }),
        acct("Expenses:Busy", "EXPENSE", { placeholder: true }),
        acct("Bank", "BANK"),
      ],
      [txn("t1", "2024-01-02", "x", [sp("Bank", -100), sp("Expenses:Busy", 100)])],
    );
    const plan = await planFullGnucashImport(t.repos, b);
    expect(accountPlan(plan, "Expenses:Hidden")).toMatchObject({
      archived: true,
      placeholder: false,
    });
    expect(accountPlan(plan, "Expenses:Folder")).toMatchObject({ placeholder: true, reason: null });
    expect(accountPlan(plan, "Expenses:Busy")).toMatchObject({
      placeholder: false,
      reason: "placeholder has splits",
    });
    await commitFullGnucashImport(t.repos, b, NO_DECISIONS);
    expect((await ledgerAccountByGuid(g("Expenses:Hidden"))).archived).toBe(true);
    expect((await ledgerAccountByGuid(g("Expenses:Folder"))).placeholder).toBe(true);
    expect((await ledgerAccountByGuid(g("Expenses:Busy"))).placeholder).toBe(false);
  });

  it("does not import a transaction with a split on a reused or mapped placeholder", async () => {
    const root = await systemAccount("root_asset");
    await t.repos.ledger.insertAccount({
      name: "Fin Folder",
      type: "ASSET",
      parent_id: root.id,
      placeholder: true,
      gnucash_guid: g("Folder"),
    });
    const b = book(
      [
        acct("Folder", "BANK"),
        acct("Assets", "ASSET", { placeholder: true }),
        acct("Bank", "BANK"),
      ],
      [
        txn("t-reused", "2024-01-02", "r", [sp("Folder", 100), sp("Bank", -100)]),
        txn("t-mapped", "2024-01-03", "m", [sp("Assets", 100), sp("Bank", -100)]),
      ],
    );
    const plan = await planFullGnucashImport(t.repos, b);
    expect(plan.new).toEqual([]);
    expect(plan.not_imported.filter((n) => n.kind === "transaction")).toEqual([
      {
        kind: "transaction",
        guid: "t-reused",
        label: "r",
        reason: "split on placeholder account Folder",
      },
      {
        kind: "transaction",
        guid: "t-mapped",
        label: "m",
        reason: "split on placeholder account Assets",
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// R6 — already imported
// ---------------------------------------------------------------------------

describe("R6 already imported", () => {
  it("recognises external_ref and link rows", async () => {
    const checking = await finAccount("Checking");
    const groceries = await t.repos.categories.insert({ name: "Groceries" });
    const acme = await t.repos.payees.insert({ name: "Acme" });
    const payment = await t.repos.payments.insert({
      payee_id: acme.id,
      account_id: checking.id,
      category_id: groceries.id,
      date: "2024-03-10",
      amount_cents: 500,
      source: "manual",
    });
    const imported = await t.repos.payments.insert({
      payee_id: acme.id,
      account_id: checking.id,
      category_id: groceries.id,
      date: "2024-03-11",
      amount_cents: 700,
      source: "gnucash",
      external_ref: "t-ref",
    });
    await t.db.execute(
      "INSERT INTO gnucash_import_links (txn_guid, transaction_id) VALUES (?, ?)",
      ["t-link", payment.id],
    );
    const b = book(
      [acct("Checking", "BANK"), acct("Groceries", "EXPENSE")],
      [
        txn("t-ref", "2024-03-11", "Acme", [sp("Checking", -700), sp("Groceries", 700)]),
        txn("t-link", "2024-03-10", "Acme", [sp("Checking", -500), sp("Groceries", 500)]),
        txn("t-new", "2024-04-10", "Acme", [sp("Checking", -900), sp("Groceries", 900)]),
      ],
    );
    const plan = await planFullGnucashImport(t.repos, b);
    expect(plan.already_imported).toEqual([
      { txn_guid: "t-ref", transaction_id: imported.id, via: "external_ref" },
      { txn_guid: "t-link", transaction_id: payment.id, via: "link" },
    ]);
    expect(plan.new.map((n) => n.txn_guid)).toEqual(["t-new"]);
    expect(plan.overlaps).toEqual([]);
  });

  it("chunks listGnucashImportLinks at 500 guids per query", async () => {
    const acme = await t.repos.payees.insert({ name: "Acme" });
    const checking = await finAccount("Checking");
    const groceries = await t.repos.categories.insert({ name: "Groceries" });
    const payment = await t.repos.payments.insert({
      payee_id: acme.id,
      account_id: checking.id,
      category_id: groceries.id,
      date: "2024-03-10",
      amount_cents: 500,
      source: "manual",
    });
    await t.db.execute(
      "INSERT INTO gnucash_import_links (txn_guid, transaction_id) VALUES (?, ?)",
      ["guid-1200", payment.id],
    );
    const guids = Array.from({ length: 1201 }, (_, index) => `guid-${index}`);
    const selectsBefore = t.calls.filter((c) => c.kind === "select").length;
    const rows = await t.repos.ledger.listGnucashImportLinks(guids);
    expect(rows).toEqual([{ txn_guid: "guid-1200", transaction_id: payment.id }]);
    expect(t.calls.filter((c) => c.kind === "select").length - selectsBefore).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// R7 — not imported
// ---------------------------------------------------------------------------

describe("R7 not imported", () => {
  const accounts = () => [
    acct("Bank", "BANK"),
    acct("Bank2", "BANK"),
    acct("Euro", "BANK", { commodity_mnemonic: "EUR" }),
  ];

  it("reports every reason and copies the reader's skipped items", async () => {
    const skipped: GnucashSkippedItem[] = [
      { kind: "price", guid: "p1", description: "USD/EUR", reason: "prices are not imported" },
      { kind: "budget", guid: null, description: "Plan", reason: "budgets are not imported" },
    ];
    const b = book(
      accounts(),
      [
        txn("t-acct", "2024-01-01", "a", [sp("Bank", 100), sp("Euro", -100)]),
        txn("t-cur", "2024-01-02", "c", [sp("Bank", 100), sp("Bank2", -100)], {
          currency_mnemonic: "EUR",
        }),
        txn("t-unbal", "2024-01-03", "u", [sp("Bank", 100), sp("Bank2", -90)]),
        txn("t-date", "2024-13-45", "d", [sp("Bank", 100), sp("Bank2", -100)]),
        txn("t-first", "2024-01-05", "f", [sp("Bank", 100), sp("Euro", -90)], {
          currency_mnemonic: "EUR",
        }),
        txn("t-ok", "2024-01-06", "ok", [sp("Bank", 100), sp("Bank2", -100)]),
      ],
      skipped,
    );
    const plan = await planFullGnucashImport(t.repos, b);
    const byGuid = new Map(plan.not_imported.map((n) => [n.guid, n]));
    expect(byGuid.get("t-acct")?.reason).toBe("split on not-imported account Euro");
    expect(byGuid.get("t-cur")?.reason).toBe("currency EUR not supported");
    expect(byGuid.get("t-unbal")?.reason).toBe("unbalanced");
    expect(byGuid.get("t-date")?.reason).toBe("invalid date 2024-13-45");
    // First matching reason wins: skipped account before currency before balance.
    expect(byGuid.get("t-first")?.reason).toBe("split on not-imported account Euro");
    expect(plan.new.map((n) => n.txn_guid)).toEqual(["t-ok"]);
    expect(plan.not_imported).toContainEqual({
      kind: "price",
      guid: "p1",
      label: "USD/EUR",
      reason: "prices are not imported",
    });
    expect(plan.not_imported).toContainEqual({
      kind: "budget",
      guid: null,
      label: "Plan",
      reason: "budgets are not imported",
    });
  });

  it("lists the price database as not imported when the reader returns prices", async () => {
    const b = {
      ...book(accounts(), []),
      prices: [{}, {}] as unknown as GnucashBook["prices"],
    };
    const plan = await planFullGnucashImport(t.repos, b);
    expect(plan.not_imported).toContainEqual({
      kind: "price",
      guid: null,
      label: "2 price(s)",
      reason:
        "prices are not imported by the full import — investment prices come with the Investments import",
    });
  });

  it("reports one-split and empty transactions in R7 order", async () => {
    const b = book(accounts(), [
      txn("t-one", "2024-01-01", "a", [sp("Bank", 100)]),
      txn("t-zero-split", "2024-01-02", "b", []),
      txn("t-one-zero", "2024-01-03", "c", [sp("Bank", 0)]),
      txn("t-unknown", "2024-01-04", "d", [
        sp("Bank", 100),
        { ...sp("Bank", -100), account_guid: "nope" },
      ]),
      txn("t-unknown-date", "2024-13-45", "e", [
        sp("Bank", 100),
        { ...sp("Bank", -100), account_guid: "nope" },
      ]),
    ]);
    const plan = await planFullGnucashImport(t.repos, b);
    const reasons = Object.fromEntries(plan.not_imported.map((n) => [n.guid, n.reason]));
    expect(reasons["t-one"]).toBe("unbalanced");
    expect(reasons["t-zero-split"]).toBe("fewer than two splits");
    expect(reasons["t-one-zero"]).toBe("fewer than two splits");
    expect(reasons["t-unknown"]).toBe("split on unknown account nope");
    expect(reasons["t-unknown-date"]).toBe("invalid date 2024-13-45");
  });

  it("puts every transaction in exactly one bucket", async () => {
    const b = book(accounts(), [
      txn("t-1", "2024-01-01", "a", [sp("Bank", 100), sp("Bank2", -100)]),
      txn("t-2", "2024-01-02", "b", [sp("Bank", 100), sp("Euro", -100)]),
      txn("t-3", "2024-01-03", "c", [sp("Bank", 100), sp("Bank2", -50)]),
    ]);
    const plan = await planFullGnucashImport(t.repos, b);
    const placed = [
      ...plan.new.map((n) => n.txn_guid),
      ...plan.overlaps.map((o) => o.txn.txn_guid),
      ...plan.already_imported.map((a) => a.txn_guid),
      ...plan.not_imported.filter((n) => n.kind === "transaction").map((n) => n.guid),
    ].sort();
    expect(placed).toEqual(["t-1", "t-2", "t-3"]);
  });
});

// ---------------------------------------------------------------------------
// R8 — payee, memo, reconcile
// ---------------------------------------------------------------------------

describe("R8 payee, memo and reconcile", () => {
  const base = () => [acct("Bank", "BANK"), acct("Bank2", "BANK")];

  it("reuses an existing payee (exact or case-insensitive), creates and dedupes the rest, and leaves empty ones null", async () => {
    const existing = await t.repos.payees.insert({ name: "Acme Store" });
    const b = book(base(), [
      txn("t1", "2024-01-01", "Acme Store", [sp("Bank", 100), sp("Bank2", -100)]),
      txn("t2", "2024-01-02", "ACME STORE", [sp("Bank", 100), sp("Bank2", -100)]),
      txn("t3", "2024-01-03", "New Place", [sp("Bank", 100), sp("Bank2", -100)]),
      txn("t4", "2024-01-04", "new place", [sp("Bank", 100), sp("Bank2", -100)]),
      txn("t5", "2024-01-05", "", [sp("Bank", 100), sp("Bank2", -100)]),
    ]);
    const plan = await planFullGnucashImport(t.repos, b);
    expect(plan.payees).toEqual([
      { name: "Acme Store", action: "reuse", payee_id: existing.id },
      { name: "New Place", action: "create", payee_id: null },
    ]);
    expect(plan.new.map((n) => n.payee_name)).toEqual([
      "Acme Store",
      "ACME STORE",
      "New Place",
      "new place",
      null,
    ]);
    await commitFullGnucashImport(t.repos, b, NO_DECISIONS);
    const rows = await t.db.select<{ name: string }>("SELECT name FROM payees ORDER BY id");
    expect(rows.map((r) => r.name)).toEqual(["Acme Store", "New Place"]);
    const used = await t.db.select<{ ref: string; payee: string | null }>(
      `SELECT t.external_ref AS ref, p.name AS payee FROM transactions t
       LEFT JOIN payees p ON p.id = t.payee_id ORDER BY t.external_ref`,
    );
    expect(used).toEqual([
      { ref: "t1", payee: "Acme Store" },
      { ref: "t2", payee: "Acme Store" },
      { ref: "t3", payee: "New Place" },
      { ref: "t4", payee: "New Place" },
      { ref: "t5", payee: null },
    ]);
  });

  it("composes transaction and split memos and maps reconcile states", async () => {
    const b = book(base(), [
      txn(
        "t1",
        "2024-01-01",
        "Rent",
        [
          sp("Bank", 100, { reconcile_state: "f", memo: "m1", action: "Deposit" }),
          sp("Bank2", -100, { reconcile_state: "v", memo: "m2" }),
          sp("Bank", 50, { reconcile_state: "c", action: "Chk" }),
          sp("Bank2", -50, { reconcile_state: "y" }),
        ],
        { num: "1042" },
      ),
      txn("t2", "2024-01-02", "", [sp("Bank", 5), sp("Bank2", -5)], { num: "7" }),
      txn("t3", "2024-01-03", "", [sp("Bank", 5), sp("Bank2", -5)]),
    ]);
    const plan = await planFullGnucashImport(t.repos, b);
    expect(plan.new[0].memo).toBe("Rent");
    expect(plan.new[0].check_number).toBe("1042");
    expect(plan.new[0].splits.map((s) => [s.memo, s.reconcile_state, s.amount_cents])).toEqual([
      ["Deposit: m1", "y", 100],
      ["m2", "n", -100],
      ["Chk: ", "c", 50],
      [null, "y", -50],
    ]);
    expect(plan.new[1].memo).toBeNull();
    expect(plan.new[1].check_number).toBe("7");
    expect(plan.new[2].memo).toBeNull();
    expect(plan.new[2].payee_name).toBeNull();
  });

  it("commit writes the number to the column and leaves the memo", async () => {
    const b = book(
      [acct("Bank", "BANK"), acct("Food", "EXPENSE")],
      [txn("t1", "2024-01-01", "Rent", [sp("Bank", -100), sp("Food", 100)], { num: "1042" })],
    );
    await commitFullGnucashImport(t.repos, b, NO_DECISIONS);
    const rows = await t.db.select<{ memo: string | null; check_number: string | null }>(
      "SELECT memo, check_number FROM transactions",
    );
    expect(rows).toEqual([{ memo: "Rent", check_number: "1042" }]);
  });

  it("keeps a number that is not all digits, or on a non-bank account, in the memo", async () => {
    const b = book(
      [acct("Bank", "BANK"), acct("Card", "CREDIT"), acct("Food", "EXPENSE")],
      [
        txn("t1", "2024-01-01", "Rent", [sp("Bank", -100), sp("Food", 100)], { num: "A12" }),
        txn("t2", "2024-01-02", "Rent", [sp("Card", -100), sp("Food", 100)], { num: "1042" }),
        txn("t3", "2024-01-03", "Rent", [sp("Bank", -100), sp("Food", 100)], {
          num: "1".repeat(21),
        }),
      ],
    );
    const plan = await planFullGnucashImport(t.repos, b);
    expect(plan.new.map((n) => [n.memo, n.check_number ?? null])).toEqual([
      ["Rent (#A12)", null],
      ["Rent (#1042)", null],
      [`Rent (#${"1".repeat(21)})`, null],
    ]);
  });

  it("does not import a transaction with an unknown reconcile state", async () => {
    const b = book(base(), [
      txn("t1", "2024-01-01", "x", [sp("Bank", 5, { reconcile_state: "q" }), sp("Bank2", -5)]),
    ]);
    const plan = await planFullGnucashImport(t.repos, b);
    expect(plan.new).toEqual([]);
    expect(plan.not_imported[0].reason).toBe("unknown reconcile state q");
  });
});

// ---------------------------------------------------------------------------
// R9 — overlaps
// ---------------------------------------------------------------------------

describe("R9 overlaps", () => {
  async function seed() {
    const checking = await finAccount("Checking");
    const groceries = await t.repos.categories.insert({ name: "Groceries" });
    const acme = await t.repos.payees.insert({ name: "Acme" });
    const pay = (date: string, amount = 2500, source: "manual" | "xlsx" | "gnucash" = "manual") =>
      t.repos.payments.insert(
        source === "xlsx"
          ? {
              payee_id: acme.id,
              account_id: checking.id,
              category_id: groceries.id,
              date,
              amount_cents: amount,
              source,
              source_sheet: "S",
              source_row: 1,
              source_col: 1,
              occurrence_index: 1,
            }
          : {
              payee_id: acme.id,
              account_id: checking.id,
              category_id: groceries.id,
              date,
              amount_cents: amount,
              source,
            },
      );
    const accounts = [acct("Checking", "BANK"), acct("Groceries", "EXPENSE")];
    const gcTxn = (guid: string, date: string, amount = 2500) =>
      txn(guid, date, "Acme", [sp("Checking", -amount), sp("Groceries", amount)]);
    return { checking, pay, accounts, gcTxn };
  }

  async function reusedBook(
    accounts: GnucashBookAccount[],
    transactions: GnucashBookTransaction[],
    checkingId: number,
  ) {
    await t.db.execute("UPDATE accounts SET gnucash_guid = ? WHERE id = ?", [
      g("Checking"),
      checkingId,
    ]);
    return book(accounts, transactions);
  }

  it("matches a payment within the window on the same funding account and amount (manual and xlsx)", async () => {
    const { checking, pay, accounts, gcTxn } = await seed();
    const manual = await pay("2024-03-10");
    const xlsx = await pay("2024-05-10", 2500, "xlsx");
    const b = await reusedBook(
      accounts,
      [gcTxn("t-m", "2024-03-12"), gcTxn("t-x", "2024-05-08")],
      checking.id,
    );
    const plan = await planFullGnucashImport(t.repos, b);
    expect(plan.new).toEqual([]);
    expect(
      plan.overlaps.map((o) => [o.txn.txn_guid, o.existing_transaction_id, o.existing_source]),
    ).toEqual([
      ["t-m", manual.id, "manual"],
      ["t-x", xlsx.id, "xlsx"],
    ]);
    expect(plan.overlaps[0]).toMatchObject({
      existing_date: "2024-03-10",
      amount_cents: 2500,
      funding_account_id: checking.id,
    });
  });

  it("prefers the closest date, then the lowest id, and misses outside the window", async () => {
    const { checking, pay, accounts, gcTxn } = await seed();
    const far = await pay("2024-03-07");
    const near = await pay("2024-03-09");
    const tieLow = await pay("2024-04-09");
    const tieHigh = await pay("2024-04-11");
    const b = await reusedBook(
      accounts,
      [
        gcTxn("t-closest", "2024-03-10"),
        gcTxn("t-tie", "2024-04-10"),
        gcTxn("t-miss", "2024-06-10"),
      ],
      checking.id,
    );
    await pay("2024-06-14"); // 4 days away: outside the default window
    const plan = await planFullGnucashImport(t.repos, b);
    expect(far.id).toBeLessThan(near.id);
    expect(tieLow.id).toBeLessThan(tieHigh.id);
    expect(plan.overlaps.map((o) => [o.txn.txn_guid, o.existing_transaction_id])).toEqual([
      ["t-closest", near.id],
      ["t-tie", tieLow.id],
    ]);
    expect(plan.new.map((n) => n.txn_guid)).toEqual(["t-miss"]);
    const widened = await planFullGnucashImport(t.repos, b, { dateWindowDays: 4 });
    expect(widened.overlaps.map((o) => o.txn.txn_guid)).toContain("t-miss");
  });

  it("never claims one existing payment twice, nor an already-linked one, nor a gnucash-source one", async () => {
    const { checking, pay, accounts, gcTxn } = await seed();
    const only = await pay("2024-03-10");
    const linked = await pay("2024-07-10");
    await pay("2024-08-10", 2500, "gnucash");
    await t.db.execute(
      "INSERT INTO gnucash_import_links (txn_guid, transaction_id) VALUES (?, ?)",
      ["t-linked-before", linked.id],
    );
    const b = await reusedBook(
      accounts,
      [
        gcTxn("t-a", "2024-03-10"),
        gcTxn("t-b", "2024-03-11"),
        gcTxn("t-linked-before", "2024-07-10"),
        gcTxn("t-other", "2024-07-11"),
        gcTxn("t-gc", "2024-08-10"),
      ],
      checking.id,
    );
    const plan = await planFullGnucashImport(t.repos, b);
    expect(plan.overlaps.map((o) => [o.txn.txn_guid, o.existing_transaction_id])).toEqual([
      ["t-a", only.id],
    ]);
    expect(plan.new.map((n) => n.txn_guid)).toEqual(["t-b", "t-other", "t-gc"]);
    expect(plan.already_imported.map((a) => a.txn_guid)).toEqual(["t-linked-before"]);
  });

  it("does not treat other shapes or amounts as overlaps", async () => {
    const { checking, pay, accounts } = await seed();
    await pay("2024-03-10");
    const b = await reusedBook(
      [...accounts, acct("Fun", "EXPENSE")],
      [
        txn("t-amount", "2024-03-10", "Acme", [sp("Checking", -2400), sp("Groceries", 2400)]),
        txn("t-three", "2024-03-10", "Acme", [
          sp("Checking", -2500),
          sp("Groceries", 2000),
          sp("Fun", 500),
        ]),
        txn("t-create", "2024-03-10", "Acme", [sp("Fun", 2500), sp("Groceries", -2500)]),
      ],
      checking.id,
    );
    const plan = await planFullGnucashImport(t.repos, b);
    expect(plan.overlaps).toEqual([]);
    expect(plan.new).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// Full scenario: R10 / R11 / R12
// ---------------------------------------------------------------------------

async function scenario() {
  const checking = await finAccount("Checking");
  const groceries = await t.repos.categories.insert({ name: "Groceries" });
  const acme = await t.repos.payees.insert({ name: "Acme Market" });
  const first = await t.repos.payments.insert({
    payee_id: acme.id,
    account_id: checking.id,
    category_id: groceries.id,
    date: "2024-03-10",
    amount_cents: 2500,
    source: "manual",
  });
  const second = await t.repos.payments.insert({
    payee_id: acme.id,
    account_id: checking.id,
    category_id: groceries.id,
    date: "2024-03-20",
    amount_cents: 1000,
    source: "xlsx",
    source_sheet: "S",
    source_row: 1,
    source_col: 1,
    occurrence_index: 1,
  });
  const b = book(
    [
      acct("Assets", "ASSET", { placeholder: true }),
      acct("Assets:Checking", "BANK"),
      acct("Assets:Savings", "BANK"),
      acct("Equity", "EQUITY", { placeholder: true }),
      acct("Equity:Opening Balances", "EQUITY"),
      acct("Expenses", "EXPENSE", { placeholder: true }),
      acct("Expenses:Fun", "EXPENSE", { placeholder: true }),
      acct("Expenses:Fun:Movies", "EXPENSE", { hidden: true }),
      acct("Expenses:Groceries", "EXPENSE"),
      acct("Income", "INCOME", { placeholder: true }),
      acct("Income:Salary", "INCOME"),
      acct("Liabilities", "LIABILITY", { placeholder: true }),
      acct("Liabilities:Visa", "CREDIT"),
    ],
    [
      txn("t-open", "2024-01-01", "", [
        sp("Assets:Savings", 10000),
        sp("Equity:Opening Balances", -10000),
      ]),
      txn("t-pay", "2024-03-12", "Acme Market", [
        sp("Assets:Checking", -2500),
        sp("Expenses:Groceries", 2500),
      ]),
      txn("t-linked", "2024-03-20", "Linked Shop", [
        sp("Assets:Checking", -1000),
        sp("Expenses:Groceries", 1000),
      ]),
      txn(
        "t-salary",
        "2024-03-25",
        "Employer Inc",
        [
          sp("Income:Salary", -300000),
          sp("Assets:Checking", 300000, { reconcile_state: "f", action: "Deposit", memo: "Pay" }),
        ],
        { num: "101" },
      ),
      txn("t-split", "2024-03-26", "", [
        sp("Liabilities:Visa", -5000),
        sp("Expenses:Groceries", 3000),
        sp("Expenses:Fun:Movies", 2000),
      ]),
      txn("t-folder", "2024-03-27", "Folder", [sp("Assets", 100), sp("Assets:Savings", -100)]),
      txn("t-eur", "2024-03-28", "Euro", [sp("Assets:Savings", 1), sp("Assets:Checking", -1)], {
        currency_mnemonic: "EUR",
      }),
    ],
  );
  return { b, checking, groceries, first, second };
}

describe("R10 commit decisions", () => {
  it("imports overlaps decided import, links the rest (missing decision = link) and creates only needed payees", async () => {
    const { b, first, second } = await scenario();
    const plan = await planFullGnucashImport(t.repos, b);
    expect(plan.overlaps.map((o) => o.txn.txn_guid)).toEqual(["t-pay", "t-linked"]);
    const result = await commitFullGnucashImport(t.repos, b, {
      overlapActions: { "t-pay": "import" },
    });
    expect(result).toEqual({
      accounts_created: 5, // Savings, Fun, Movies, Salary, Visa
      accounts_linked: 2, // Checking, Groceries
      payees_created: 1, // Employer Inc ("Linked Shop" is only linked; Acme exists)
      transactions_inserted: 4, // t-open, t-pay, t-salary, t-split
      links_created: 1, // t-linked
    });
    const links = await t.db.select<{ txn_guid: string; transaction_id: number }>(
      "SELECT txn_guid, transaction_id FROM gnucash_import_links",
    );
    expect(links).toEqual([{ txn_guid: "t-linked", transaction_id: second.id }]);
    const imported = await t.db.select<{ external_ref: string; source: string }>(
      "SELECT external_ref, source FROM transactions WHERE source = 'gnucash' ORDER BY external_ref",
    );
    expect(imported).toEqual([
      { external_ref: "t-open", source: "gnucash" },
      { external_ref: "t-pay", source: "gnucash" },
      { external_ref: "t-salary", source: "gnucash" },
      { external_ref: "t-split", source: "gnucash" },
    ]);
    // The existing transactions are untouched; the import added its own copy.
    expect((await t.repos.payments.get(first.id))?.source).toBe("manual");
    expect((await t.repos.payments.get(second.id))?.source).toBe("xlsx");
    expect((await t.db.select("SELECT 1 FROM payees WHERE name = 'Linked Shop'")).length).toBe(0);
    // Created account details.
    const movies = await ledgerAccountByGuid(g("Expenses:Fun:Movies"));
    const fun = await ledgerAccountByGuid(g("Expenses:Fun"));
    expect(movies).toMatchObject({ parent_id: fun.id, archived: true, placeholder: false });
    expect(fun.placeholder).toBe(true);
    // Split detail: reconcile map, memo, num.
    const [salary] = await t.db.select<{ memo: string; id: number }>(
      "SELECT memo, id FROM transactions WHERE external_ref = 't-salary'",
    );
    expect(salary.memo).toBe("Employer Inc");
    const deposit = await t.db.select<{ memo: string; reconcile_state: string }>(
      "SELECT memo, reconcile_state FROM splits WHERE transaction_id = ? AND amount_cents > 0",
      [salary.id],
    );
    expect(deposit).toEqual([{ memo: "Deposit: Pay", reconcile_state: "y" }]);
  });

  it("links every overlap when no decisions are given", async () => {
    const { b } = await scenario();
    const result = await commitFullGnucashImport(t.repos, b, NO_DECISIONS);
    expect(result).toMatchObject({ transactions_inserted: 3, links_created: 2 });
  });

  it("re-plans instead of trusting an earlier preview", async () => {
    const { b } = await scenario();
    const preview = await planFullGnucashImport(t.repos, b);
    expect(preview.new.length).toBeGreaterThan(0);
    const first = await commitFullGnucashImport(t.repos, b, NO_DECISIONS);
    const second = await commitFullGnucashImport(t.repos, b, NO_DECISIONS);
    expect(first.transactions_inserted).toBeGreaterThan(0);
    expect(second).toEqual({
      accounts_created: 0,
      accounts_linked: 0,
      payees_created: 0,
      transactions_inserted: 0,
      links_created: 0,
    });
  });
});

describe("R5 placeholder at commit", () => {
  async function overlapBook() {
    const checking = await finAccount("Checking");
    const acme = await t.repos.payees.insert({ name: "Acme" });
    const cat = await t.repos.categories.insert({ name: "Elsewhere Cat" });
    await t.repos.payments.insert({
      payee_id: acme.id,
      account_id: checking.id,
      category_id: cat.id,
      date: "2024-03-10",
      amount_cents: 2500,
      source: "manual",
    });
    return book(
      [
        acct("Checking", "BANK"),
        acct("Expenses", "EXPENSE", { placeholder: true }),
        acct("Expenses:Busy", "EXPENSE", { placeholder: true }),
      ],
      [txn("t-o", "2024-03-11", "Acme", [sp("Checking", -2500), sp("Expenses:Busy", 2500)])],
    );
  }

  it("keeps a created placeholder when its only overlap is linked", async () => {
    const b = await overlapBook();
    expect((await planFullGnucashImport(t.repos, b)).overlaps).toHaveLength(1);
    await commitFullGnucashImport(t.repos, b, NO_DECISIONS);
    expect((await ledgerAccountByGuid(g("Expenses:Busy"))).placeholder).toBe(true);
  });

  it("still flips it when the overlap is imported", async () => {
    const b = await overlapBook();
    await commitFullGnucashImport(t.repos, b, { overlapActions: { "t-o": "import" } });
    expect((await ledgerAccountByGuid(g("Expenses:Busy"))).placeholder).toBe(false);
  });
});

describe("R11 importGnucashBook", () => {
  it("emits exactly one db.batch with no row-returning statement", async () => {
    const { b } = await scenario();
    const calls = spyOnBatch();
    await commitFullGnucashImport(t.repos, b, { overlapActions: { "t-pay": "import" } });
    expect(calls).toHaveLength(1);
    const statements = calls[0];
    expect(statements.length).toBeGreaterThan(20);
    const text = statements.map((s) => s.sql).join("\n");
    // The batch exercised accounts, payees, matches, imported overlaps and links.
    for (const needle of [
      "INSERT INTO accounts",
      "INSERT INTO payees",
      "UPDATE accounts SET gnucash_guid = ?",
      "INSERT INTO gnucash_import_links",
    ]) {
      expect(text).toContain(needle);
    }
    for (const { sql } of statements) {
      const stripped = sql
        .replace(/^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, "")
        .trim()
        .toLowerCase();
      expect(stripped).not.toMatch(/^(select|with|values|pragma|explain)\b/);
      expect(stripped).not.toContain("returning");
    }
  });

  it("rolls the whole commit back when a matched account already holds a different guid", async () => {
    const checking = await finAccount("Checking");
    const b = book(
      [acct("Checking", "BANK"), acct("Savings", "BANK")],
      [txn("t1", "2024-01-01", "x", [sp("Checking", -100), sp("Savings", 100)])],
    );
    const plan = await planFullGnucashImport(t.repos, b);
    expect(accountPlan(plan, "Checking").action).toBe("match");
    const before = await tableCounts();
    // The account is claimed by another guid after the preview (and between plan and write).
    const original = t.repos.ledger.importGnucashBook.bind(t.repos.ledger);
    let calls = 0;
    t.repos.ledger.importGnucashBook = async (input) => {
      calls += 1;
      await t.db.execute("UPDATE accounts SET gnucash_guid = 'someone-else' WHERE id = ?", [
        checking.id,
      ]);
      return original(input);
    };
    await expect(commitFullGnucashImport(t.repos, b, NO_DECISIONS)).rejects.toThrow();
    expect(calls).toBe(1);
    expect(await tableCounts()).toEqual(before);
    expect((await ledgerAccountByGuid("someone-else")).id).toBe(checking.id);
  });

  it("passes the guard for an account that already holds the same guid, and fails for a missing account", async () => {
    const checking = await finAccount("Checking");
    await t.db.execute("UPDATE accounts SET gnucash_guid = 'same' WHERE id = ?", [checking.id]);
    const empty = { accounts: [], payees: [], transactions: [], links: [] };
    await expect(
      t.repos.ledger.importGnucashBook({
        ...empty,
        account_links: [{ account_id: checking.id, gnucash_guid: "same" }],
      }),
    ).resolves.toMatchObject({ accounts_linked: 1 });
    await expect(
      t.repos.ledger.importGnucashBook({
        ...empty,
        account_links: [{ account_id: 999_999, gnucash_guid: "same" }],
      }),
    ).rejects.toThrow();
  });

  it("writes nothing for any injected failure point (atomicity)", async () => {
    const { b } = await scenario();
    const before = await tableCounts();
    const probe = spyOnBatch();
    await commitFullGnucashImport(t.repos, b, NO_DECISIONS).catch(() => undefined);
    const total = probe[0].length;
    // Reset by reopening a fresh scenario for the real runs.
    t.close();
    for (const failAt of [0, 1, Math.floor(total / 2), total - 1, total, total + 5]) {
      t = openTestDb();
      const fresh = await scenario();
      const startCounts = await tableCounts();
      expect(startCounts).toEqual(before);
      await expect(
        commitFullGnucashImport(t.repos, fresh.b, NO_DECISIONS, {
          fail_after_statement_count: failAt,
        }),
      ).rejects.toThrow();
      expect(await tableCounts()).toEqual(startCounts);
      expect(await t.db.select("SELECT 1 FROM accounts WHERE gnucash_guid IS NOT NULL")).toEqual(
        [],
      );
      t.close();
    }
    t = openTestDb();
  });
});

describe("R12 idempotent re-run and ledger integrity", () => {
  it("imports nothing the second time and leaves a balanced, FK-clean ledger", async () => {
    const { b, checking } = await scenario();
    await commitFullGnucashImport(t.repos, b, { overlapActions: { "t-pay": "import" } });
    const counts = await tableCounts();
    const plan = await planFullGnucashImport(t.repos, b);
    expect(plan.new).toEqual([]);
    expect(plan.overlaps).toEqual([]);
    expect(plan.already_imported.map((a) => [a.txn_guid, a.via]).sort()).toEqual([
      ["t-linked", "link"],
      ["t-open", "external_ref"],
      ["t-pay", "external_ref"],
      ["t-salary", "external_ref"],
      ["t-split", "external_ref"],
    ]);
    const reuse = plan.accounts.filter((a) => a.action === "create");
    expect(reuse).toEqual([]);
    expect(accountPlan(plan, "Assets:Checking")).toMatchObject({
      action: "reuse",
      ledger_account_id: checking.id,
    });
    expect(accountPlan(plan, "Assets:Savings").action).toBe("reuse");
    const again = await commitFullGnucashImport(t.repos, b, NO_DECISIONS);
    expect(again.transactions_inserted + again.accounts_created + again.links_created).toBe(0);
    expect(await tableCounts()).toEqual(counts);

    const unbalanced = await t.db.select(
      "SELECT transaction_id FROM splits GROUP BY transaction_id HAVING SUM(amount_cents) != 0",
    );
    expect(unbalanced).toEqual([]);
    expect(await t.db.select("PRAGMA foreign_key_check")).toEqual([]);
    // Balances equal the sum of the imported GnuCash split values.
    const savings = await ledgerAccountByGuid(g("Assets:Savings"));
    const [sum] = await t.db.select<{ s: number }>(
      "SELECT SUM(amount_cents) AS s FROM splits WHERE account_id = ?",
      [savings.id],
    );
    expect(sum.s).toBe(10000);
  });
});

describe("parent_label", () => {
  it("parent_label for created accounts", async () => {
    await finAccount("Checking");
    const incomeRoot = await systemAccount("root_income");
    const plan = await planFullGnucashImport(
      t.repos,
      book([
        acct("Expenses", "EXPENSE", { placeholder: true }),
        acct("Expenses:Refunds", "INCOME"),
        acct("Expenses:Food", "EXPENSE", { placeholder: true }),
        acct("Expenses:Food:Dining", "EXPENSE"),
        acct("Checking", "BANK"),
        acct("Euro", "BANK", { commodity_mnemonic: "EUR" }),
        acct("Stock", "STOCK"),
      ]),
    );
    expect(accountPlan(plan, "Expenses:Refunds")).toMatchObject({
      action: "create",
      reparented: true,
      parent_label: incomeRoot.name,
    });
    expect(accountPlan(plan, "Expenses:Food:Dining")).toMatchObject({
      action: "create",
      parent_label: "Expenses:Food",
    });
    expect(accountPlan(plan, "Expenses:Food").parent_label).toBe(
      (await systemAccount("root_expense")).name,
    );
    expect(accountPlan(plan, "Expenses")).toMatchObject({ action: "map", parent_label: "" });
    expect(accountPlan(plan, "Checking")).toMatchObject({ action: "match", parent_label: "" });
    expect(accountPlan(plan, "Euro")).toMatchObject({ action: "skip", parent_label: "" });
    expect(accountPlan(plan, "Stock")).toMatchObject({ action: "skip", parent_label: "" });
  });
});

describe("summarizeFullImport", () => {
  it("summarizeFullImport matches the commit", async () => {
    const { b } = await scenario();
    const plan = await planFullGnucashImport(t.repos, b);
    const summary = summarizeFullImport(plan, NO_DECISIONS);
    expect(summary).toEqual({
      transactions_to_insert: 3,
      payees_to_create: ["Employer Inc"],
      accounts_to_create: 5,
      accounts_to_match: 2,
      overlaps_to_link: 2,
      overlaps_to_import: 0,
      nothing_to_write: false,
    });
    // "t-pay" (Acme exists) imported: one more transaction, no new payee.
    expect(summarizeFullImport(plan, { overlapActions: { "t-pay": "import" } })).toMatchObject({
      transactions_to_insert: 4,
      payees_to_create: ["Employer Inc"],
      overlaps_to_link: 1,
      overlaps_to_import: 1,
    });
    // "t-linked" imported: its new payee joins; linked-only it did not.
    expect(summarizeFullImport(plan, { overlapActions: { "t-linked": "import" } })).toMatchObject({
      transactions_to_insert: 4,
      payees_to_create: ["Linked Shop", "Employer Inc"],
    });
    expect(summary.payees_to_create).not.toContain("Linked Shop");

    const result = await commitFullGnucashImport(t.repos, b, NO_DECISIONS);
    expect(result).toEqual({
      accounts_created: summary.accounts_to_create,
      accounts_linked: summary.accounts_to_match,
      payees_created: summary.payees_to_create.length,
      transactions_inserted: summary.transactions_to_insert,
      links_created: summary.overlaps_to_link,
    });
    const after = summarizeFullImport(await planFullGnucashImport(t.repos, b), NO_DECISIONS);
    expect(after.nothing_to_write).toBe(true);
  });
});

describe("re-import after migration 25 (version 24 book)", () => {
  it("recognises a transaction imported as `Gift (#12)` by its guid, with no new row", async () => {
    t.close();
    // Raw SQL: the version 24 schema predates the code's column lists.
    t = openTestDb({ upToVersion: 24 });
    const root = (role: string) => `(SELECT id FROM accounts WHERE system_role = '${role}')`;
    await t.db.execute(
      `INSERT INTO accounts (id, name, type, subtype, parent_id, gnucash_guid) VALUES
       (101, 'Bank', 'ASSET', 'bank', ${root("root_asset")}, '${g("Bank")}'),
       (103, 'Food', 'EXPENSE', NULL, ${root("root_expense")}, '${g("Food")}')`,
    );
    await t.db.execute(
      "INSERT INTO transactions (id, date, memo, source, external_ref) VALUES (1, '2026-03-15', 'Gift (#12)', 'gnucash', 'txn-v24')",
    );
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (1, 103, 4858), (1, 101, -4858)",
    );
    t.applyRemainingMigrations();
    const [migrated] = await t.db.select<{ memo: string | null; check_number: string | null }>(
      "SELECT memo, check_number FROM transactions WHERE id = 1",
    );
    expect(migrated).toEqual({ memo: "Gift", check_number: "12" });

    const b = book(
      [acct("Bank", "BANK"), acct("Food", "EXPENSE")],
      [txn("txn-v24", "2026-03-15", "Gift", [sp("Bank", -4858), sp("Food", 4858)], { num: "12" })],
    );
    const before = await tableCounts();
    const plan = await planFullGnucashImport(t.repos, b);
    expect(plan.new).toEqual([]);
    expect(plan.overlaps).toEqual([]);
    expect(plan.already_imported).toEqual([
      { txn_guid: "txn-v24", transaction_id: 1, via: "external_ref" },
    ]);
    expect(await tableCounts()).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Stable 0.58: E15 prices, E17 shared constants, E25 brokerage cash
// ---------------------------------------------------------------------------

describe("E15 price count survives a malformed price row", () => {
  it("reports the valid prices as a count and the malformed row on its own", async () => {
    const skipped: GnucashSkippedItem[] = [
      { kind: "price", guid: "p-bad", description: "ODD/USD", reason: "price is not positive" },
    ];
    const b = {
      ...book([acct("Bank", "BANK")], [], skipped),
      prices: [{}, {}, {}] as unknown as GnucashBook["prices"],
    };
    const plan = await planFullGnucashImport(t.repos, b);
    const prices = plan.not_imported.filter((n) => n.kind === "price");
    expect(prices).toHaveLength(2);
    expect(prices.map((n) => n.label).sort()).toEqual(["3 price(s)", "ODD/USD"]);
  });
});

describe("E17 shared constants", () => {
  it("names the GnuCash extensions and the book currency once", () => {
    expect([...GNUCASH_EXTENSIONS].sort()).toEqual(["db", "gnucash", "sql", "sqlite", "xml"]);
    const accounts = [
      acct("A", "BANK"),
      acct("B", "BANK", { commodity_mnemonic: "EUR" }),
      acct("C", "BANK"),
    ];
    // Both shapes (the account list, or the book that carries it) give the same answer.
    expect(bookCurrencyOf(accounts)).toBe("USD");
    expect(bookCurrencyOf(book(accounts))).toBe("USD");
    expect(bookCurrencyOf([])).toBe("USD");
  });
});

describe("E25 cash-only brokerage transactions", () => {
  const stock = (path: string): GnucashBookAccount =>
    acct(path, "STOCK", {
      commodity_namespace: "NASDAQ",
      commodity_mnemonic: "EXA",
      commodity_fullname: "Example Alpha",
    });
  const accounts = () => [
    acct("Assets", "ASSET", { placeholder: true }),
    acct("Assets:Checking", "BANK"),
    acct("Assets:Brokerage", "ASSET", { placeholder: true }),
    acct("Assets:Brokerage:Cash", "BANK"),
    stock("Assets:Brokerage:EXA"),
    acct("Income", "INCOME", { placeholder: true }),
    acct("Income:Interest", "INCOME"),
    acct("Expenses", "EXPENSE", { placeholder: true }),
    acct("Expenses:Fees", "EXPENSE"),
  ];
  const txns = () => [
    // cash in from checking, cash out to checking, interest, a fee, a non-brokerage txn
    txn("c-in", "2024-05-01", "Transfer in", [
      sp("Assets:Checking", -500_00),
      sp("Assets:Brokerage:Cash", 500_00),
    ]),
    txn("c-out", "2024-05-02", "Transfer out", [
      sp("Assets:Brokerage:Cash", -120_00),
      sp("Assets:Checking", 120_00),
    ]),
    txn("c-int", "2024-05-03", "Interest", [
      sp("Income:Interest", -1_50),
      sp("Assets:Brokerage:Cash", 1_50),
    ]),
    txn("c-fee", "2024-05-04", "Fee", [
      sp("Assets:Brokerage:Cash", -2_00),
      sp("Expenses:Fees", 2_00),
    ]),
    txn("c-split", "2024-05-05", "Three way", [
      sp("Assets:Brokerage:Cash", 10_00),
      sp("Assets:Checking", -6_00),
      sp("Expenses:Fees", -4_00),
    ]),
    txn("plain", "2024-05-06", "Groceries", [
      sp("Assets:Checking", -30_00),
      sp("Expenses:Fees", 30_00),
    ]),
    txn("buy", "2024-05-07", "Buy", [
      sp("Assets:Brokerage:Cash", -50_00),
      sp("Assets:Brokerage:EXA", 50_00, { quantity_num: 5, quantity_denom: 1 }),
    ]),
  ];

  it("stages cash lines in the investment review and keeps them out of the full import", async () => {
    const b = book(accounts(), txns());
    expect([...brokerageCashTransactions(b).keys()].sort()).toEqual([
      "c-fee",
      "c-in",
      "c-int",
      "c-out",
      "c-split",
    ]);
    const files = gnucashInvestmentFiles(b, "USD");
    expect(files).toHaveLength(1);
    const lines = files[0].lines.filter((l) => l.source_location !== "gnucash:txn:buy");
    const by = (guid: string) => lines.find((l) => l.source_location === `gnucash:txn:${guid}`);
    expect(by("c-in")).toMatchObject({
      kind: "cash_in",
      amount_cents: 500_00,
      counter_account_hint: "Assets:Checking",
    });
    expect(by("c-out")).toMatchObject({
      kind: "cash_out",
      amount_cents: -120_00,
      counter_account_hint: "Assets:Checking",
    });
    expect(by("c-int")).toMatchObject({
      kind: "interest",
      amount_cents: 1_50,
      counter_account_hint: null,
    });
    expect(by("c-fee")).toMatchObject({ kind: "fee", amount_cents: -2_00 });
    // Cash against two accounts cannot be one line: it is listed, never dropped.
    expect(by("c-split")).toBeUndefined();
    expect(files[0].unparsed.map((u) => u.location)).toContain("gnucash:txn:c-split");

    // Every brokerage cash transaction is staged or listed by the review and is not in the
    // full import; the plain transaction is in the full import only.
    const plan = await planFullGnucashImport(t.repos, b);
    const inFull = new Set(plan.new.map((n) => n.txn_guid));
    const skippedByFull = new Map(plan.not_imported.map((n) => [n.guid, n.reason]));
    for (const guid of ["c-in", "c-out", "c-int", "c-fee", "c-split"]) {
      expect(inFull.has(guid), guid).toBe(false);
      expect(skippedByFull.get(guid), guid).toMatch(/brokerage cash/);
      const inReview =
        lines.some((l) => l.source_location === `gnucash:txn:${guid}`) ||
        files[0].unparsed.some((u) => u.location === `gnucash:txn:${guid}`);
      expect(inReview, guid).toBe(true);
    }
    expect(inFull.has("plain")).toBe(true);
    expect(skippedByFull.has("plain")).toBe(false);
    // Trades stay where they were: in the review only.
    expect(inFull.has("buy")).toBe(false);
  });
});

describe("E25 a top-level category holding investments is not a brokerage", () => {
  it("keeps the ordinary accounts beside a stock account in the full import", async () => {
    const accounts = [
      acct("Assets", "ASSET"),
      acct("Assets:Checking", "BANK"),
      acct("Assets:Savings", "BANK"),
      acct("Assets:EXA", "STOCK", {
        commodity_namespace: "NASDAQ",
        commodity_mnemonic: "EXA",
      }),
    ];
    const b = book(accounts, [
      txn("t1", "2024-05-01", "Move", [sp("Assets:Checking", -5_00), sp("Assets:Savings", 5_00)]),
    ]);
    expect(brokerageCashTransactions(b).size).toBe(0);
    const plan = await planFullGnucashImport(t.repos, b);
    expect(plan.new.map((n) => n.txn_guid)).toEqual(["t1"]);
  });
});
