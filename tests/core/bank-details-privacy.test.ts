/**
 * Privacy: bank details (account and routing numbers and the rest) must never reach
 * the AI assistant, neither through the `v_ai_*` views nor through any read tool.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BANK_DETAILS_FIELDS,
  createAgentToolCatalog,
  type AgentTool,
  type AgentToolContext,
  type BankDetails,
  type ReadonlySqlPort,
} from "../../src/core";
import { BUILT_IN_MODULES } from "../../src/modules/built-in";
import { assistants } from "../../src/modules/registry";
import { createBusiness, createCustomer } from "../../src/core/business/businesses";
import { createDraft, issueInvoice } from "../../src/core/business/invoices";
import { postTransaction } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// Unique values, one per field, valid for the field's own validation.
const SENTINELS: BankDetails = {
  bank_name: "SENTINEL-BANK-NAME-7f31",
  holder_name: "SENTINEL-HOLDER-NAME-7f32",
  routing_number: "021000021",
  wire_routing_number: "011401533",
  swift_code: "SNTLUS77",
  account_number: "9173846205517",
  phone: "SENTINEL-PHONE-7f35",
  website: "sentinel-site-7f36.example.com",
  address: "SENTINEL-ADDRESS-7f37",
  notes: "SENTINEL-NOTES-7f38",
};

const TODAY = "2026-03-15";

let t: TestDb;
let stored: BankDetails;
let sentinelTexts: string[];
let accountId: number;
let transactionId: number;
let invoiceNumber: string;
let taxLineIds: number[];
let checkingSplitId: number;
let foodAccountId: number;

/** A port that runs the SQL for real against the temp database. */
function realPort(): ReadonlySqlPort {
  return {
    async query(sql, maxRows) {
      const rows = await t.db.select<Record<string, string | number | null>>(sql);
      const columns = rows.length === 0 ? [] : Object.keys(rows[0]);
      return {
        columns,
        rows: rows.slice(0, maxRows).map((row) => columns.map((c) => row[c])),
        truncated: rows.length > maxRows,
      };
    },
  };
}

function ctx(): AgentToolContext {
  return { repos: t.repos, today: TODAY, sqlTool: realPort() };
}

beforeEach(async () => {
  t = openTestDb();
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  const equity = await t.repos.ledger.getSystemAccount("opening_balances");
  const expense = await t.repos.ledger.getSystemAccount("root_expense");
  const account = await t.repos.ledger.insertAccount({
    name: "Checking",
    type: "ASSET",
    subtype: "bank",
    parent_id: root!.id,
  });
  accountId = account.id;
  await t.repos.bankDetails.save(accountId, SENTINELS);
  stored = (await t.repos.bankDetails.get(accountId)) as BankDetails;
  const taxLines = await t.repos.taxLines.list();
  taxLineIds = [taxLines[0].id, taxLines[1].id];
  await t.repos.taxLines.setAccountTaxLine(accountId, taxLineIds[0]);
  // Precondition for every test below: all ten sentinels are really stored.
  sentinelTexts = BANK_DETAILS_FIELDS.flatMap((f) => {
    const value = stored?.[f];
    return typeof value === "string" && value !== "" ? [value] : [];
  });
  const payee = await t.repos.payees.insert({ name: "Corner Store" });
  const policy = await t.repos.insurance.createPolicy({ insurer: "Fabrikam", label: "Home" });
  await t.repos.insurance.addDocument(policy.id, {
    kind: "policy",
    archived_path: "insurance/Fabrikam/Home/policy.pdf",
    sha256: "f".repeat(64),
    original_name: "policy.pdf",
    source: "upload",
    page_count: 1,
    pages: [{ page_no: 1, text: "Coverage limit applies per occurrence." }],
  });
  const food = await t.repos.ledger.insertAccount({
    name: "Food",
    type: "EXPENSE",
    parent_id: expense!.id,
  });
  const tx = await postTransaction(t.repos.ledger, {
    date: "2025-06-01",
    payee_id: payee.id,
    memo: "Groceries",
    splits: [
      { account_id: food.id, amount_cents: 1000 },
      { account_id: accountId, amount_cents: -1000 },
    ],
  });
  transactionId = tx.id;
  foodAccountId = food.id;
  const splitRows = await t.repos.agentQueries.listSplits({ accountIds: [accountId] }, 10, 0);
  checkingSplitId = splitRows.rows.find((r) => r.transactionId === tx.id)!.splitId;
  await postTransaction(t.repos.ledger, {
    date: "2025-01-01",
    splits: [
      { account_id: accountId, amount_cents: 50000 },
      { account_id: equity!.id, amount_cents: -50000 },
    ],
  });
  const biz = await createBusiness(t.repos, { name: "Acme Consulting" });
  const customer = await createCustomer(t.repos, { business_id: biz.id, name: "Alpha Corp" });
  const draft = await createDraft(t.repos, {
    business_id: biz.id,
    customer_id: customer.id,
    lines: [{ kind: "hourly", description: "Dev", quantity_milli: 1000, unit_price_cents: 8500 }],
  });
  const inv = await issueInvoice(t.repos, draft.id, { issueDate: "2026-02-01" });
  invoiceNumber = inv.number as string;
});

afterEach(() => t.close());

function expectNoSentinel(text: string, where: string): void {
  for (const sentinel of sentinelTexts) {
    expect(text.includes(sentinel), `${where} leaked ${sentinel}`).toBe(false);
  }
}

describe("bank details privacy: v_ai_* views", () => {
  // Fails if save() stops writing to account_bank_details (the values are read back from the book).
  it("stores all ten sentinels (precondition)", () => {
    expect(sentinelTexts).toHaveLength(10);
    expect(new Set(sentinelTexts).size).toBe(10);
    expect(stored.account_number).toBe(SENTINELS.account_number);
  });

  // Fails if any v_ai_* view (or a new one) selects a column from account_bank_details,
  // e.g. adding `bd.account_number` to v_ai_accounts.
  it("no v_ai_* view returns a sentinel in any cell or column name", async () => {
    const views = await t.db.select<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'view' AND name LIKE 'v_ai_%' ORDER BY name",
    );
    expect(views.length).toBeGreaterThanOrEqual(4);
    for (const { name } of views) {
      const rows = await t.db.select<Record<string, unknown>>(`SELECT * FROM ${name}`);
      expectNoSentinel(JSON.stringify(rows), name);
      expectNoSentinel(JSON.stringify(Object.keys(rows[0] ?? {})), `${name} columns`);
    }
    // The accounts view must actually contain the account, so the scan is not vacuous.
    const accounts = await t.db.select<{ name: string }>("SELECT name FROM v_ai_accounts");
    expect(accounts.map((a) => a.name)).toContain("Checking");
  });

  // Fails if a v_ai_* view exposes a column named after a bank-details field.
  it("no v_ai_* view has a bank-details column name", async () => {
    const views = await t.db.select<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'view' AND name LIKE 'v_ai_%'",
    );
    for (const { name } of views) {
      const columns = await t.db.select<{ name: string }>(`PRAGMA table_info(${name})`);
      for (const column of columns) {
        expect(BANK_DETAILS_FIELDS as readonly string[]).not.toContain(column.name);
      }
    }
  });
});

describe("bank details privacy: agent tools", () => {
  const READ_ARGS: Record<string, unknown> = {
    list_accounts: {},
    resolve_payee: { text: "Corner" },
    resolve_account: { text: "Checking" },
    list_tax_lines: {},
    sum_by: { group: "account", date_range: { year: 2025 } },
    list_transactions: { date_range: { year: 2025 } },
    compare_periods: { range_a: { year: 2025 }, range_b: { year: 2024 } },
    tax_line_summary: { year: 2025 },
    get_transaction: { id: -1 }, // replaced with the real id below
    account_balance: { account_id: -1 }, // replaced with the real id below
    recurring_bills: {},
    bills_list: {},
    documents_search: { query: "x" },
    documents_read_page: { file: "insurance/Fabrikam/Home/policy.pdf" },
    insurance_policies_list: {},
    receipts_list: {},
    receipts_prepare_record: {
      payee: "Corner Store",
      date: "2025-06-01",
      total: 1,
      account: "Checking",
    },
    bills_prepare_record_payment: {
      payee: "Corner Store",
      amount: 1,
      paid_date: "2025-06-01",
      account: "Checking",
    },
    ledger_prepare_create_account: { name: "Spare Fund", parent: "Assets" },
    ledger_prepare_add_transaction: {
      kind: "payment",
      payee: "Corner Store",
      amount: 1,
      account: "Checking",
      date: "2025-06-01",
    },
    find_anomalies: { date_range: { year: 2025 } },
    run_readonly_sql: { sql: "SELECT * FROM v_ai_accounts" },
    list_customers: {},
    find_customer: { query: "Alpha" },
    list_invoices: {},
    get_invoice: {}, // replaced with the real invoice number below
    receivables_overview: {},
    list_unbilled_time: {},
    list_estimates: {},
    business_revenue: { from: "2026-01-01", to: "2026-12-31" },
  };

  // Tools whose result must name the Checking account; an empty result would pass the scan.
  const ACCOUNT_TOOLS = [
    "list_accounts",
    "resolve_account",
    "sum_by",
    "list_transactions",
    "tax_line_summary",
    "get_transaction",
    "account_balance",
    "run_readonly_sql",
  ];

  // Only recategorize results echo account paths; the other proposals describe memos, payees,
  // tax lines and marks, so they are checked for a staged item instead.
  const PROPOSALS_NAMING_ACCOUNT = ["propose_recategorize_splits"];

  // Proposal tools stage a change set (never touching the book) and echo account paths.
  function proposeArgs(): Record<string, unknown> {
    return {
      propose_recategorize_splits: {
        title: "Move",
        items: [{ split_id: checkingSplitId, to_account_id: foodAccountId }],
      },
      propose_edit_memos: {
        title: "Memo",
        items: [{ transaction_id: transactionId, split_id: checkingSplitId, memo: "Edited" }],
      },
      propose_set_payees: {
        title: "Payee",
        items: [{ transaction_id: transactionId, payee_name: "Another Store" }],
      },
      propose_tax_lines: {
        title: "Tax",
        items: [{ account_id: accountId, tax_line_id: taxLineIds[1] }],
      },
      propose_reconcile_marks: {
        title: "Mark",
        account_id: accountId,
        transaction_ids: [transactionId],
      },
    };
  }

  // prepare_* tools act on customers, invoices and time; they are listed for drift and called
  // with customer and invoice arguments in "no prepare_ tool returns a sentinel" below.
  const PREPARE_NAMES = [
    "prepare_create_customer",
    "prepare_update_customer",
    "prepare_create_invoice",
    "prepare_update_invoice_draft",
    "prepare_issue_invoice",
    "prepare_mark_invoice_sent",
    "prepare_record_invoice_payment",
    "prepare_void_invoice",
    "prepare_delete_invoice",
    "prepare_create_credit_note",
    "prepare_write_off_invoice",
    "prepare_create_estimate",
    "prepare_convert_estimate",
    "prepare_log_time",
    "prepare_bill_unbilled_time",
    "prepare_create_recurring_schedule",
    "prepare_delete_recurring_schedule",
    "prepare_log_reminder",
    "prepare_donate_invoice",
  ];

  /** The catalog the app offers: core tools plus the installed modules' tools, as ChatPage builds it. */
  function catalog(): AgentTool[] {
    return createAgentToolCatalog({
      sqlToolEnabled: true,
      proposalsEnabled: true,
      moduleTools: assistants(BUILT_IN_MODULES).flatMap((a) => a.createTools()),
    });
  }

  const isProposal = (tool: AgentTool) => tool.spec.name.startsWith("propose_");
  const isPrepare = (tool: AgentTool) => tool.spec.name.startsWith("prepare_");
  const isRead = (tool: AgentTool) => !isProposal(tool) && !isPrepare(tool);

  function argsFor(name: string): unknown {
    if (name === "get_transaction") return { id: transactionId };
    if (name === "account_balance") return { account_id: accountId };
    if (name === "get_invoice") return { invoice: invoiceNumber };
    return READ_ARGS[name];
  }

  // Fails when a read, propose_ or prepare_ tool is added to the catalog without arguments
  // (or a listed name) in this test, so a new tool cannot slip past the scan unchecked.
  it("covers every tool in the catalog and no tool that no longer exists", () => {
    const names = (pick: (tool: AgentTool) => boolean) =>
      catalog()
        .filter(pick)
        .map((tool) => tool.spec.name)
        .sort();
    expect(names(isRead)).toEqual(Object.keys(READ_ARGS).sort());
    expect(names(isProposal)).toEqual(Object.keys(proposeArgs()).sort());
    expect(names(isPrepare)).toEqual([...PREPARE_NAMES].sort());
    expect(names(isRead).length).toBeGreaterThanOrEqual(21);
  });

  // Fails if any prepare_ tool, called with arguments that name the customer and invoice (so most
  // of them prepare a real action), returns a bank-details value in its result or its error, or
  // if preparing writes anything. At least 8 must prepare an action, so the scan is not vacuous.
  it("no prepare_ tool returns a sentinel and none writes", async () => {
    const before = await t.db.select("SELECT * FROM account_bank_details");
    const customersBefore = await t.db.select("SELECT id, name FROM customers ORDER BY id");
    let prepared = 0;
    for (const tool of catalog().filter(isPrepare)) {
      const result = await tool.run(
        {
          business: "Acme Consulting",
          customer: "Alpha Corp",
          invoice: invoiceNumber,
          name: "Beta Ltd",
          description: "Dev",
          quantity: 1,
          unit_price: 85,
          amount: 10,
          date: "2026-02-10",
          hours: 1,
          to: "2026-12-31",
        },
        ctx(),
      );
      expect(typeof result.ok, tool.spec.name).toBe("boolean");
      expectNoSentinel(JSON.stringify(result), tool.spec.name);
      if (result.ok) prepared += 1;
    }
    expect(prepared).toBeGreaterThanOrEqual(8);
    expect(await t.db.select("SELECT * FROM account_bank_details")).toEqual(before);
    expect(await t.db.select("SELECT id, name FROM customers ORDER BY id")).toEqual(
      customersBefore,
    );
  });

  // Fails if any read tool, called with valid arguments, returns a bank-details value, or if
  // an account-bearing tool returns an empty result (which would make the scan vacuous).
  it("no read tool returns a sentinel", async () => {
    for (const tool of catalog().filter(isRead)) {
      const result = await tool.run(argsFor(tool.spec.name), ctx());
      expect(result.ok, `${tool.spec.name}: ${JSON.stringify(result)}`).toBe(true);
      expectNoSentinel(JSON.stringify(result), tool.spec.name);
      if (ACCOUNT_TOOLS.includes(tool.spec.name)) {
        expect(JSON.stringify(result), tool.spec.name).toContain("Checking");
      }
    }
  });

  // Fails if a propose_ tool (or the shared result builder) returns a bank-details value, or
  // returns a result that does not name the account.
  it("no propose_ tool returns a sentinel", async () => {
    const args = proposeArgs();
    for (const tool of catalog().filter(isProposal)) {
      const result = await tool.run(args[tool.spec.name], ctx());
      expect(result.ok, `${tool.spec.name}: ${JSON.stringify(result)}`).toBe(true);
      expectNoSentinel(JSON.stringify(result), tool.spec.name);
      // The result must hold a staged item (not be empty); those that echo account paths
      // must name the account, so a leak through the shared builder has data to attach to.
      expect(JSON.stringify(result), tool.spec.name).toContain('"item_count":1');
      if (PROPOSALS_NAMING_ACCOUNT.includes(tool.spec.name)) {
        expect(JSON.stringify(result), tool.spec.name).toContain("Checking");
      }
    }
  });

  // Fails if a leaking v_ai_* view is reachable through the run_readonly_sql tool.
  it("run_readonly_sql over every v_ai_* view returns no sentinel", async () => {
    const sqlTool = catalog().find((tool) => tool.spec.name === "run_readonly_sql")!;
    const views = await t.db.select<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'view' AND name LIKE 'v_ai_%'",
    );
    for (const { name } of views) {
      const result = await sqlTool.run({ sql: `SELECT * FROM ${name}` }, ctx());
      expect(result.ok, name).toBe(true);
      expectNoSentinel(JSON.stringify(result), `run_readonly_sql ${name}`);
    }
  });
});
