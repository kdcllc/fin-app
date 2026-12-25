import { readdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as core from "../../src/core";
import * as businessReports from "../../src/core/business/business-reports";
import * as collections from "../../src/core/business/collections";
import * as email from "../../src/core/business/email";
import * as estimates from "../../src/core/business/estimates";
import * as invoiceXlsx from "../../src/core/business/invoice-xlsx-import";
import * as recurring from "../../src/core/business/recurring";
import * as statements from "../../src/core/business/statements";
import * as timeLog from "../../src/core/business/time-log";
import {
  ValidationError,
  confirmMatch,
  createBusiness,
  createCustomer,
  createDraft,
  createRepositories,
  daysPastDue,
  isOpenInvoice,
  issueInvoice,
  parseTrackerDateCell,
  setDepositAccounts,
  type Business,
  type Customer,
  type InvoiceWithBalance,
  type Repositories,
  type TrackerCell,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CORE_DIR = join(ROOT, "src/core");

const MODULES: Record<string, Record<string, unknown>> = {
  estimates,
  recurring,
  "time-log": timeLog,
  email,
  collections,
  "business-reports": businessReports,
  statements,
  "invoice-xlsx-import": invoiceXlsx,
};

/** The frozen § D function names, by owning module. */
const FUNCTIONS: Record<string, string[]> = {
  estimates: [
    "deriveEstimateStatus",
    "nextEstimateNumberPreview",
    "createEstimate",
    "updateEstimate",
    "deleteEstimate",
    "markEstimateSent",
    "acceptEstimate",
    "declineEstimate",
    "convertEstimateToInvoice",
    "listEstimates",
    "getEstimateDetail",
    "buildEstimateRenderSpec",
    "recordEstimateDocument",
  ],
  recurring: [
    "nextRunDate",
    "createRecurringSchedule",
    "updateRecurringSchedule",
    "deleteRecurringSchedule",
    "listRecurringSchedules",
    "getRecurringScheduleForInvoice",
    "generateDueRecurringDrafts",
  ],
  "time-log": [
    "createTimeEntry",
    "updateTimeEntry",
    "deleteTimeEntry",
    "listTimeEntries",
    "billUnbilledTime",
  ],
  email: ["buildMailto", "fillTemplate", "resolveEmailTemplate", "parseEmailList"],
  collections: [
    "effectiveLateFeeRule",
    "lateFeeAmountCents",
    "recordReminder",
    "listReminders",
    "lastReminderByInvoice",
    "buildInvoiceEmail",
    "buildReminderEmail",
    "buildCustomerReminderEmail",
    "buildEstimateEmail",
    "suggestLateFees",
    "createLateFeeInvoice",
  ],
  "business-reports": [
    "revenueReport",
    "set1099Reported",
    "reconcile1099",
    "yearEndIncomeSummary",
    "formatYearEndIncomeCsv",
    "trackerExportRows",
  ],
  statements: ["buildStatementSpec"],
  "invoice-xlsx-import": ["planInvoiceXlsxImport", "commitInvoiceXlsxImport"],
};
const CONSTANTS: Record<string, string[]> = {
  email: ["EMAIL_PLACEHOLDERS", "DEFAULT_EMAIL_TEMPLATES"],
  "invoice-xlsx-import": ["DEFAULT_INVOICE_XLSX_CELL_MAP"],
};

const EXPORT_DECL =
  /export\s+(?:declare\s+)?(?:async\s+)?(?:function|const|let|var|class|interface|type|enum)\s+(\w+)/g;
const EXPORT_LIST = /export\s+(?:type\s+)?\{([^}]*)\}/g;

function declaredExports(source: string): string[] {
  const names: string[] = [];
  for (const m of source.matchAll(EXPORT_DECL)) names.push(m[1]);
  for (const m of source.matchAll(EXPORT_LIST)) {
    for (const part of m[1].split(",")) {
      const name = part
        .trim()
        .split(/\s+as\s+/)
        .pop()
        ?.replace(/^type\s+/, "");
      if (name) names.push(name);
    }
  }
  return names;
}

interface ScanFile {
  file: string;
  source: string;
}

function coreFiles(): ScanFile[] {
  // Top-level src/core plus the three module folders; `file` stays the basename (owner labels).
  return [
    CORE_DIR,
    ...["business", "privacy", "investments"].map((d) => join(CORE_DIR, d)),
  ].flatMap((dir) =>
    readdirSync(dir)
      .filter((f) => f.endsWith(".ts"))
      .map((file) => ({ file, source: readFileSync(join(dir, file), "utf8") })),
  );
}

/** Symbols declared by a file other than their owner, as `symbol@file`. */
function findCollisions(files: ScanFile[], owners: Map<string, string>): string[] {
  const out: string[] = [];
  for (const { file, source } of files) {
    for (const name of declaredExports(source)) {
      const owner = owners.get(name);
      if (owner !== undefined && owner !== file) out.push(`${name}@${file}`);
    }
  }
  return out;
}

function symbolOwners(): Map<string, string> {
  const owners = new Map<string, string>();
  for (const [mod, names] of Object.entries(FUNCTIONS)) {
    for (const n of names) owners.set(n, `${mod}.ts`);
  }
  for (const [mod, names] of Object.entries(CONSTANTS)) {
    for (const n of names) owners.set(n, `${mod}.ts`);
  }
  const types = readFileSync(join(CORE_DIR, "business/business-types.ts"), "utf8");
  for (const n of declaredExports(types)) owners.set(n, "business-types.ts");
  return owners;
}

describe("frozen API surface", () => {
  it("exports every § D function and constant from the barrel by identity", () => {
    for (const [mod, names] of Object.entries({ ...FUNCTIONS })) {
      const ns = MODULES[mod];
      for (const n of [...names, ...(CONSTANTS[mod] ?? [])]) {
        expect(typeof ns[n] === "function" || typeof ns[n] === "object", n).toBe(true);
        expect((core as Record<string, unknown>)[n], n).toBe(ns[n]);
      }
    }
  });

  it("re-exports every export of each new module by identity", () => {
    for (const ns of Object.values(MODULES)) {
      for (const [k, v] of Object.entries(ns)) {
        expect((core as Record<string, unknown>)[k], k).toBe(v);
      }
    }
  });

  it("declares exactly 49 skeleton functions", () => {
    expect(Object.values(FUNCTIONS).flat()).toHaveLength(49);
  });

  it("has no name collisions with other src/core files", () => {
    expect(findCollisions(coreFiles(), symbolOwners())).toEqual([]);
  });

  it("the collision scan catches an injected duplicate", () => {
    const injected: ScanFile = {
      file: "evil.ts",
      source: "export function createEstimate() {}\nexport type { Estimate };",
    };
    const found = findCollisions([...coreFiles(), injected], symbolOwners());
    expect(found).toContain("createEstimate@evil.ts");
    expect(found).toContain("Estimate@evil.ts");
  });

  it("exposes the five new repositories, inside withTransaction too", async () => {
    const t = openTestDb();
    try {
      const keys = ["estimates", "recurringSchedules", "timeLog", "collections", "businessReports"];
      const repos = createRepositories(t.db);
      for (const k of keys) expect(repos, k).toHaveProperty(k);
      await repos.withTransaction(async (tx) => {
        for (const k of keys) expect(tx, k).toHaveProperty(k);
      });
    } finally {
      t.close();
    }
  });

  it("holds the exact constant values", () => {
    expect(core.EMAIL_PLACEHOLDERS).toEqual([
      "customer",
      "number",
      "total",
      "balance",
      "due_date",
      "days_overdue",
      "business",
    ]);
    expect(core.DEFAULT_EMAIL_TEMPLATES).toEqual({
      invoice: {
        subject: "Invoice {number} from {business}",
        body: "Hello {customer},\n\nPlease find attached invoice {number} for {total}, due {due_date}.\n\nThank you,\n{business}",
      },
      reminder: {
        subject: "Reminder: invoice {number} is {days_overdue} days overdue",
        body: "Hello {customer},\n\nThis is a friendly reminder that invoice {number} for {total} was due on {due_date} and has a balance of {balance}.\n\nThank you,\n{business}",
      },
      estimate: {
        subject: "Estimate {number} from {business}",
        body: "Hello {customer},\n\nPlease find attached estimate {number} for {total}, valid until {due_date}.\n\nThank you,\n{business}",
      },
    });
    expect(core.DEFAULT_INVOICE_XLSX_CELL_MAP).toEqual({
      business_name: { row: 2, col: 1 },
      issue_date: { row: 2, col: 4 },
      number: { row: 3, col: 4 },
      customer_external_id: { row: 4, col: 4 },
      bill_to_email: { row: 5, col: 2 },
      bill_to_company: { row: 6, col: 2 },
      bill_to_address: [
        { row: 7, col: 2 },
        { row: 8, col: 2 },
      ],
      bill_to_phone: { row: 9, col: 2 },
      period_start: { row: 6, col: 4 },
      period_end: { row: 7, col: 4 },
      rate: { row: 8, col: 4 },
      total: { row: 21, col: 4 },
      line_header_row: 11,
      line_first_row: 12,
      line_columns: { date: 1, description: 2, hours: 3, amount: 4 },
    });
  });
});

describe("parseTrackerDateCell", () => {
  const cell = (
    kind: TrackerCell["kind"],
    text: string,
    isoDate: string | null = null,
  ): TrackerCell => ({
    row: 0,
    col: 0,
    kind,
    text,
    isoDate,
    formula: null,
  });
  it("accepts the documented forms", () => {
    expect(parseTrackerDateCell(cell("date", "x", "2026-03-05"))).toBe("2026-03-05");
    expect(parseTrackerDateCell(cell("string", "2026-03-05"))).toBe("2026-03-05");
    expect(parseTrackerDateCell(cell("string", "3/5/2026"))).toBe("2026-03-05");
    expect(parseTrackerDateCell(cell("string", "3/5/26"))).toBe("2026-03-05");
    expect(parseTrackerDateCell(cell("number", "46017"))).toBe("2025-12-26");
  });
  it("rejects impossible dates, bool and error cells", () => {
    expect(parseTrackerDateCell(cell("string", "2026-02-30"))).toBeNull();
    expect(parseTrackerDateCell(cell("bool", "TRUE"))).toBeNull();
    expect(parseTrackerDateCell(cell("error", "#DIV/0!"))).toBeNull();
  });
});

describe("isOpenInvoice and daysPastDue", () => {
  const base = {
    kind: "invoice",
    status: "sent",
    balance_cents: 100,
    due_date: "2026-03-10",
    issue_date: "2026-03-01",
  } as unknown as InvoiceWithBalance;
  const make = (over: Partial<InvoiceWithBalance>) => ({ ...base, ...over }) as InvoiceWithBalance;

  it("open means a sent invoice with a positive balance", () => {
    expect(isOpenInvoice(base)).toBe(true);
    expect(isOpenInvoice(make({ status: "draft" }))).toBe(false);
    expect(isOpenInvoice(make({ status: "void" }))).toBe(false);
    expect(isOpenInvoice(make({ kind: "credit_note" }))).toBe(false);
    expect(isOpenInvoice(make({ balance_cents: 0 }))).toBe(false);
  });

  it("daysPastDue uses due_date then issue_date", () => {
    expect(daysPastDue(base, "2026-03-10")).toBe(0);
    expect(daysPastDue(base, "2026-03-11")).toBe(1);
    expect(daysPastDue(make({ due_date: null }), "2026-03-02")).toBe(1);
    expect(daysPastDue(make({ due_date: null, issue_date: null }), "2026-03-02")).toBe(0);
  });
});

describe("confirmMatch source option", () => {
  let t: TestDb;
  let repos: Repositories;
  let biz: Business;
  let cust: Customer;
  let checking: number;
  let income: number;

  async function root(name: string, type: string, role: string): Promise<number> {
    const r = await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [
      role,
    ]);
    return (
      await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
        name,
        type,
        r[0].id,
      ])
    ).lastInsertId;
  }
  async function deposit(cents: number): Promise<number> {
    const txn = await t.db.execute("INSERT INTO transactions (date) VALUES ('2026-03-25')");
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?), (?, ?, ?)",
      [txn.lastInsertId, checking, cents, txn.lastInsertId, income, -cents],
    );
    return txn.lastInsertId;
  }
  async function openInvoice(cents: number) {
    const d = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      lines: [{ kind: "item", description: "Svc", quantity_milli: 1000, unit_price_cents: cents }],
    });
    return issueInvoice(repos, d.id, { issueDate: "2026-02-13" });
  }
  const suggestion = (transaction_id: number, invoice_id: number, amount_cents: number) => ({
    transaction_id,
    allocations: [{ invoice_id, amount_cents }],
    rule: "exact" as const,
    confidence: "high" as const,
  });
  const sources = () =>
    t.db.select<{ source: string; transaction_id: number | null }>(
      "SELECT source, transaction_id FROM invoice_payments",
    );

  beforeEach(async () => {
    t = openTestDb();
    repos = t.repos;
    biz = await createBusiness(repos, { name: "Acme" });
    cust = await createCustomer(repos, { business_id: biz.id, name: "Globex" });
    checking = await root("Checking", "ASSET", "root_asset");
    income = await root("Consulting", "INCOME", "root_income");
    await setDepositAccounts(repos, biz.id, [checking]);
  });
  afterEach(() => t.close());

  it("stores 'match' by default", async () => {
    const inv = await openInvoice(5000);
    const dep = await deposit(5000);
    await confirmMatch(repos, suggestion(dep, inv.id, 5000));
    expect(await sources()).toEqual([{ source: "match", transaction_id: dep }]);
  });

  it("stores 'manual' with the deposit link when asked", async () => {
    const inv = await openInvoice(5000);
    const dep = await deposit(5000);
    await confirmMatch(repos, suggestion(dep, inv.id, 5000), { source: "manual" });
    expect(await sources()).toEqual([{ source: "manual", transaction_id: dep }]);
  });

  it("an explicit undefined source keeps the 'match' default", async () => {
    const inv = await openInvoice(5000);
    const dep = await deposit(5000);
    await confirmMatch(repos, suggestion(dep, inv.id, 5000), { source: undefined });
    expect((await sources())[0].source).toBe("match");
  });

  it("rejects any other source and writes nothing", async () => {
    const inv = await openInvoice(5000);
    const dep = await deposit(5000);
    await expect(
      confirmMatch(repos, suggestion(dep, inv.id, 5000), { source: "tracker_import" as never }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await sources()).toEqual([]);
  });
});

describe("page stylesheet stubs", () => {
  const STUBS = [
    "estimates",
    "time-log",
    "invoices-extras",
    "invoice-import",
    "collections",
    "business-reports",
    "business-settings",
  ];
  it("App.css imports each stub and each stub exists", () => {
    const css = readFileSync(join(ROOT, "src/App.css"), "utf8");
    for (const name of STUBS) {
      expect(css).toContain(`@import "./styles/pages/${name}.css";`);
      expect(existsSync(join(ROOT, `src/styles/pages/${name}.css`)), name).toBe(true);
    }
  });
});
