/**
 * Seed a demo book for the site screenshots. FICTITIOUS DATA ONLY.
 *
 * Run by `capture.sh` (bundled with esbuild, then run with node) against a book file that
 * the app itself has just created and migrated — this script never applies a schema of its
 * own. Everything is written through the public core API (`src/core`) over a file-backed
 * better-sqlite3 adapter that mirrors `tests/support/test-db.ts`. Money is integer cents.
 *
 * Usage: node seed.cjs <book.db> <today YYYY-MM-DD>
 * Dates are relative to <today>, so the screenshots always show "recent" activity.
 *
 * Beyond the ledger, statement import and invoices, the book exercises the 0.18–0.22 features:
 * check numbers on checking payments, expense categories sorted by purpose (Sample Studio LLC,
 * Personal, and one imported category left in Needs review), business spending for the
 * Business Reports profit and loss, and one saved Ask chat (stored messages only; no model).
 */
import BetterSqlite3 from "better-sqlite3";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  addHolding,
  BROKER_CATALOG,
  applyCsvMapping,
  closeBrokerageAccount,
  commitStatementImport,
  confirmMatch,
  createBrokerageAccount,
  createBusiness,
  createCategory,
  createCustomer,
  createDraft,
  createMetalLocation,
  createMetalProduct,
  finish,
  installModule,
  issueInvoice,
  listCandidates,
  mapSqliteError,
  markSent,
  naturalBalance,
  parseStatementFile,
  planStatementImport,
  postTransaction,
  recordBuy,
  recordContribution,
  recordMetalBuy,
  setCategoriesPurpose,
  setCleared,
  setDepositAccounts,
  setOpeningBalance,
  setSpotPrice,
  startOrResume,
  voidInvoice,
  createRepositories,
  type BatchStatement,
  type CsvMapping,
  type Database,
  type ExecuteResult,
  type LedgerAccount,
  type LineDecision,
  type NewSplit,
  type Repositories,
  type SqlValue,
} from "../../src/core";

// ------------------------------------------------------------------ file-backed adapter

/** Open an existing (app-migrated) book file; same semantics as tests/support/test-db.ts. */
function openFileDb(path: string): { db: Database; close(): void; userVersion(): number } {
  const raw = new BetterSqlite3(path, { fileMustExist: true });
  raw.pragma("foreign_keys = ON");
  raw.pragma("busy_timeout = 5000");

  async function execute(sql: string, params: SqlValue[] = []): Promise<ExecuteResult> {
    try {
      const r = raw.prepare(sql).run(...params);
      return { lastInsertId: Number(r.lastInsertRowid), rowsAffected: r.changes };
    } catch (error) {
      throw mapSqliteError(error);
    }
  }
  async function select<T>(sql: string, params: SqlValue[] = []): Promise<T[]> {
    try {
      return raw.prepare(sql).all(...params) as T[];
    } catch (error) {
      throw mapSqliteError(error);
    }
  }
  function runStatements(statements: BatchStatement[]): ExecuteResult[] {
    return statements.map((s, index) => {
      try {
        const r = raw.prepare(s.sql).run(...s.params);
        return { lastInsertId: Number(r.lastInsertRowid), rowsAffected: r.changes };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw mapSqliteError(new Error(`batch statement ${index} failed: ${message}`));
      }
    });
  }
  let sp = 0;
  const txHandle: Database = {
    execute,
    select,
    async batch(statements) {
      sp += 1;
      const name = `seed_sp_${sp}`;
      raw.exec(`SAVEPOINT ${name}`);
      try {
        const out = runStatements(statements);
        raw.exec(`RELEASE ${name}`);
        return out;
      } catch (error) {
        raw.exec(`ROLLBACK TO ${name}`);
        raw.exec(`RELEASE ${name}`);
        throw error;
      }
    },
    transaction: (work) => work(txHandle),
  };

  /**
   * Apply a module's migration files (src-tauri/migrations/modules/<id>/NNNN_*.sql, found from the
   * repo root, which capture.sh makes the working directory) above the recorded version, then
   * record the version: the same steps as the app's own installer.
   */
  function applyModule(moduleId: string): void {
    const dir = resolve(process.cwd(), "src-tauri/migrations/modules", moduleId);
    const files = existsSync(dir)
      ? readdirSync(dir)
          .filter((n) => /^\d{4}_.*\.sql$/.test(n))
          .sort()
      : [];
    if (files.length === 0) throw new Error(`unknown module: ${moduleId}`);
    const latest = Number.parseInt(files[files.length - 1].slice(0, 4), 10);
    const row = raw
      .prepare("SELECT version FROM module_schema WHERE module_id = ?")
      .get(moduleId) as { version: number } | undefined;
    const current = row?.version ?? 0;
    if (current >= latest) return;
    raw.pragma("foreign_keys = OFF");
    try {
      raw.exec("BEGIN");
      try {
        for (const n of files.filter((f) => Number.parseInt(f.slice(0, 4), 10) > current)) {
          raw.exec(readFileSync(join(dir, n), "utf8"));
        }
        if ((raw.pragma("foreign_key_check") as unknown[]).length > 0) {
          throw new Error(`module ${moduleId} left foreign key violations`);
        }
        raw
          .prepare(
            `INSERT INTO module_schema (module_id, version) VALUES (?, ?)
             ON CONFLICT(module_id) DO UPDATE SET version = excluded.version`,
          )
          .run(moduleId, latest);
        raw.exec("COMMIT");
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    } finally {
      raw.pragma("foreign_keys = ON");
    }
  }

  const db: Database = {
    execute,
    select,
    async batch(statements) {
      raw.exec("BEGIN");
      try {
        const out = runStatements(statements);
        raw.exec("COMMIT");
        return out;
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    },
    async transaction(work) {
      raw.exec("BEGIN IMMEDIATE");
      try {
        const out = await work(txHandle);
        raw.exec("COMMIT");
        return out;
      } catch (error) {
        raw.exec("ROLLBACK");
        throw error;
      }
    },
    async applyModuleSchema(moduleId: string): Promise<void> {
      applyModule(moduleId);
    },
  };
  return {
    db,
    close: () => {
      raw.pragma("wal_checkpoint(TRUNCATE)");
      raw.close();
    },
    userVersion: () => Number(raw.pragma("user_version", { simple: true })),
  };
}

// ------------------------------------------------------------------ date helpers

function parseIso(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}
function iso(date: Date): string {
  return date.toISOString().slice(0, 10);
}
function addDays(isoDate: string, days: number): string {
  return iso(new Date(parseIso(isoDate).getTime() + days * 86_400_000));
}
/** The `day`th of the month `offset` months from `today`'s month (day clamped to the month). */
function dayOf(today: string, offset: number, day: number): string {
  const t = parseIso(today);
  const first = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + offset, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return iso(new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(day, last))));
}
function endOfMonth(today: string, offset: number): string {
  return dayOf(today, offset, 31);
}

// ------------------------------------------------------------------ seed

async function main(): Promise<void> {
  const [bookPath, today] = process.argv.slice(2);
  if (!bookPath || !/^\d{4}-\d{2}-\d{2}$/.test(today ?? "")) {
    throw new Error("usage: node seed.cjs <book.db> <today YYYY-MM-DD>");
  }
  const file = openFileDb(bookPath);
  if (file.userVersion() === 0) {
    throw new Error("book has user_version 0 — let the app create and migrate it first");
  }
  const repos: Repositories = createRepositories(file.db);
  const ledger = repos.ledger;

  // A new book is core-only (since 0.47.0): the Business, Investments and Data brokers tables
  // exist only once their modules are installed, so install them before seeding their data. This
  // is what the Modules section's Install button does (schema first, then the stored choice).
  for (const moduleId of ["business", "investments", "data-brokers"]) {
    await installModule(repos, moduleId);
  }

  const existing = await file.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM transactions");
  if (existing[0].n !== 0) throw new Error("book is not empty; refusing to seed twice");

  const sys = async (role: Parameters<typeof ledger.getSystemAccount>[0]) => {
    const a = await ledger.getSystemAccount(role);
    if (a === null) throw new Error(`missing system account ${role}`);
    return a;
  };
  const rootAsset = await sys("root_asset");
  const rootLiability = await sys("root_liability");
  const rootIncome = await sys("root_income");
  const rootExpense = await sys("root_expense");

  const acct = (
    name: string,
    parent: LedgerAccount,
    extra: { subtype?: "bank" | "savings" | "credit_card" | "loan"; last4?: string } = {},
  ) =>
    ledger.insertAccount({
      name,
      type: parent.type,
      parent_id: parent.id,
      subtype: extra.subtype ?? null,
      last4: extra.last4 ?? null,
    });

  // Accounts (all names made up).
  const checking = await acct("Sample Bank Checking", rootAsset, {
    subtype: "bank",
    last4: "0101",
  });
  const savings = await acct("Sample Bank Savings", rootAsset, {
    subtype: "savings",
    last4: "0202",
  });
  const visa = await acct("Example Visa", rootLiability, { subtype: "credit_card", last4: "4242" });
  const autoLoan = await acct("Demo Auto Loan", rootLiability, { subtype: "loan" });
  const salary = await acct("Salary", rootIncome);
  const consulting = await acct("Consulting Income", rootIncome);
  const interest = await acct("Interest Income", rootIncome);
  const housing = await ledger.insertAccount({
    name: "Housing",
    type: "EXPENSE",
    parent_id: rootExpense.id,
    placeholder: true,
  });
  const rent = await acct("Rent", housing);
  const utilities = await acct("Utilities", housing);
  const groceries = await acct("Groceries", rootExpense);
  const household = await acct("Household Supplies", rootExpense);
  const dining = await acct("Dining Out", rootExpense);
  const fuel = await acct("Fuel", rootExpense);
  const insurance = await acct("Insurance", rootExpense);
  const phone = await acct("Phone & Internet", rootExpense);
  const loanInterest = await acct("Loan Interest", rootExpense);

  // Payees (fictitious).
  /** Default categories must be expense accounts, so income payees get none. */
  const payee = async (name: string, category: LedgerAccount | null) =>
    (
      await repos.payees.insert({
        name,
        default_category_id: category?.type === "EXPENSE" ? category.id : null,
      })
    ).id;
  const pPayroll = await payee("Acme Co Payroll", salary);
  const pLandlord = await payee("Maple Street Apartments", rent);
  const pPower = await payee("City Power & Light", utilities);
  const pMarket = await payee("Fresh Market", groceries);
  const pCafe = await payee("Corner Cafe", dining);
  const pFuel = await payee("QuickFuel", fuel);
  const pInsure = await payee("Pine Mutual Insurance", insurance);
  const pTelecom = await payee("Northwind Telecom", phone);
  const pAutoFin = await payee("Sample Auto Finance", null);
  const pBank = await payee("Sample Bank", interest);
  const pAcmeAch = await payee("ACME CO ACH", consulting);
  const pGlobexAch = await payee("GLOBEX EXAMPLE INC", consulting);
  const pInitechCheck = await payee("INITECH DEMO LTD", consulting);
  await payee("Bluebird Bakery", dining);
  await payee("Hilltop Hardware", household);

  // ---------------------------------------------------------------- business + category purposes
  // Created before the transactions so its expense categories can carry their spending.
  const biz = await createBusiness(repos, {
    name: "Sample Studio LLC",
    legal_name: "Sample Studio LLC",
    address: "100 Example Avenue\nSpringfield, ST 00000",
    email: "billing@example.com",
    payment_terms_days: 30,
    payment_instructions: "ACH to Sample Bank, account ending 0101.",
    thank_you_message: "Thank you for your business!",
    legal_structure: "single_member_llc",
    tax_treatment: "schedule_c",
  });
  await setDepositAccounts(repos, biz.id, [checking.id]);
  const bizCategory = async (name: string, taxLine: string) =>
    (
      await createCategory(repos, {
        name,
        purpose: { kind: "business", business_id: biz.id },
        taxLine,
      })
    ).account;
  const coworking = await bizCategory("Coworking Space", "schedule_c.rent_other");
  const software = await bizCategory("Software Subscriptions", "schedule_c.office");
  const supplies = await bizCategory("Studio Supplies", "schedule_c.supplies");
  const travel = await bizCategory("Client Travel", "schedule_c.travel");
  // Personal categories; Household Supplies (fed by the imported card statement) stays in
  // Needs review so that group shows.
  await setCategoriesPurpose(
    repos,
    [housing, groceries, dining, fuel, insurance, phone, loanInterest].map((a) => a.id),
    { kind: "personal" },
  );
  const pCowork = await payee("Hive Example Coworking", coworking);
  const pSoftware = await payee("Cloudnine Demo Software", software);
  const pSupplies = await payee("Paperclip Sample Supply", supplies);
  const pAirline = await payee("Sample Air", travel);

  // Opening balances on the first day of the month three months back.
  const start = dayOf(today, -3, 1);
  await setOpeningBalance(ledger, checking.id, start, 4_250_00);
  await setOpeningBalance(ledger, savings.id, start, 12_000_00);
  await setOpeningBalance(ledger, visa.id, start, 380_25);
  await setOpeningBalance(ledger, autoLoan.id, start, 18_500_00);

  const post = (
    date: string,
    payeeId: number | null,
    splits: NewSplit[],
    memo?: string,
    checkNumber?: string,
  ) =>
    postTransaction(ledger, {
      date,
      payee_id: payeeId,
      memo: memo ?? null,
      check_number: checkNumber ?? null,
      splits,
    });
  /** Paper checks from the checking account, numbered in date order. */
  let nextCheck = 1041;
  const checkNo = () => String(nextCheck++);
  /** Money out of `from` into expense/asset `to` (natural amount, positive cents). */
  const spend = (
    date: string,
    payeeId: number | null,
    from: LedgerAccount,
    to: LedgerAccount,
    cents: number,
    memo?: string,
    checkNumber?: string,
  ) =>
    post(
      date,
      payeeId,
      [
        { account_id: to.id, amount_cents: cents },
        { account_id: from.id, amount_cents: -cents },
      ],
      memo,
      checkNumber,
    );
  const income = (
    date: string,
    payeeId: number | null,
    into: LedgerAccount,
    from: LedgerAccount,
    cents: number,
    memo?: string,
  ) =>
    post(
      date,
      payeeId,
      [
        { account_id: into.id, amount_cents: cents },
        { account_id: from.id, amount_cents: -cents },
      ],
      memo,
    );

  const groceryAmounts = [
    86_42, 112_17, 74_90, 131_05, 95_60, 104_33, 69_48, 122_76, 88_14, 99_99, 117_40, 81_25,
  ];
  const diningAmounts = [24_50, 41_80, 18_75, 36_20, 29_95, 52_10];
  const utilityAmounts = [112_40, 98_75, 131_20, 127_85];
  const supplyAmounts = [64_18, 38_90, 112_45, 47_30];
  let g = 0;
  let d = 0;
  // Months -3, -2, -1 in full; the current month only up to today. The latest full month's
  // card activity arrives through the statement import below instead of by hand.
  for (let m = -3; m <= 0; m += 1) {
    const upTo = m === 0 ? today : endOfMonth(today, m);
    const on = (day: number) => {
      const date = dayOf(today, m, day);
      return date <= upTo ? date : null;
    };
    const run = async (day: number, fn: (date: string) => Promise<unknown>) => {
      const date = on(day);
      if (date !== null) await fn(date);
    };
    await run(1, (dt) => income(dt, pPayroll, checking, salary, 2_850_00, "Semi-monthly pay"));
    // Paid by check: the register's Check # column shows these numbers.
    await run(2, (dt) =>
      spend(dt, pCowork, checking, coworking, 275_00, "Desk membership", checkNo()),
    );
    await run(3, (dt) => spend(dt, pLandlord, checking, rent, 1_650_00, "Monthly rent", checkNo()));
    await run(6, (dt) => spend(dt, pSoftware, checking, software, 89_00, "Design suite plan"));
    await run(5, (dt) =>
      post(
        dt,
        null,
        [
          { account_id: savings.id, amount_cents: 300_00 },
          { account_id: checking.id, amount_cents: -300_00 },
        ],
        "Transfer to savings",
      ),
    );
    await run(9, (dt) =>
      spend(dt, pPower, checking, utilities, utilityAmounts[(m + 3) % 4], undefined, checkNo()),
    );
    await run(12, (dt) =>
      spend(dt, pInsure, checking, insurance, 142_00, "Auto + renters", checkNo()),
    );
    await run(17, (dt) =>
      spend(dt, pSupplies, checking, supplies, supplyAmounts[(m + 3) % 4], "Studio supplies"),
    );
    if (m === -2) {
      await run(23, (dt) =>
        spend(dt, pAirline, checking, travel, 386_40, "Flight to client workshop"),
      );
    }
    await run(15, (dt) => income(dt, pPayroll, checking, salary, 2_850_00, "Semi-monthly pay"));
    // Loan payment: one split transaction (principal + interest).
    await run(20, (dt) =>
      post(
        dt,
        pAutoFin,
        [
          { account_id: autoLoan.id, amount_cents: 355_00, memo: "Principal" },
          { account_id: loanInterest.id, amount_cents: 57_50, memo: "Interest" },
          { account_id: checking.id, amount_cents: -412_50 },
        ],
        "Auto loan payment",
      ),
    );
    await run(28, (dt) =>
      income(dt, pBank, savings, interest, 10_25 + (m + 3) * 35, "Interest paid"),
    );
    if (m !== -1) {
      // Card activity entered by hand (month -1 comes from the imported statement).
      for (const day of [4, 11, 18, 25]) {
        await run(day, async (dt) => {
          if (day === 11) {
            // A split grocery run: food plus household supplies.
            const food = groceryAmounts[g++ % groceryAmounts.length];
            await post(dt, pMarket, [
              { account_id: groceries.id, amount_cents: food, memo: "Food" },
              { account_id: household.id, amount_cents: 28_00, memo: "Cleaning supplies" },
              { account_id: visa.id, amount_cents: -(food + 28_00) },
            ]);
          } else {
            await spend(dt, pMarket, visa, groceries, groceryAmounts[g++ % groceryAmounts.length]);
          }
        });
      }
      await run(7, (dt) =>
        spend(dt, pCafe, visa, dining, diningAmounts[d++ % diningAmounts.length]),
      );
      await run(14, (dt) => spend(dt, pFuel, visa, fuel, 48_30 + (m + 3) * 125));
      await run(22, (dt) =>
        spend(dt, pCafe, visa, dining, diningAmounts[d++ % diningAmounts.length]),
      );
      await run(19, (dt) => spend(dt, pTelecom, visa, phone, 79_99));
    } else {
      // Entered by hand before the statement arrived: the import links to it instead of duplicating.
      await run(19, (dt) => spend(dt, pTelecom, visa, phone, 79_99));
    }
    // Card payment from checking.
    await run(26, (dt) =>
      post(
        dt,
        null,
        [
          { account_id: visa.id, amount_cents: 600_00 },
          { account_id: checking.id, amount_cents: -600_00 },
        ],
        "Card payment",
      ),
    );
  }

  // ---------------------------------------------------------------- statement import (CSV)
  const m1 = (day: number) => dayOf(today, -1, day);
  const csvLines: [string, string, number][] = [
    [m1(4), "FRESH MARKET #112", 93_27],
    [m1(7), "CORNER CAFE", 33_40],
    [m1(11), "FRESH MARKET #112", 127_64],
    [m1(14), "QUICKFUEL 0457", 52_80],
    [m1(19), "NORTHWIND TELECOM", 79_99],
    [m1(21), "BLUEBIRD BAKERY", 16_45],
    [m1(22), "CORNER CAFE", 44_15],
    [m1(25), "FRESH MARKET #112", 108_02],
    [m1(27), "HILLTOP HARDWARE", 63_18],
  ];
  const cents = (c: number) => `${Math.trunc(c / 100)}.${String(c % 100).padStart(2, "0")}`;
  const csvText =
    "Date,Description,Debit,Credit\n" +
    csvLines.map(([dt, desc, c]) => `${dt},${desc},${cents(c)},`).join("\n") +
    "\n";
  const csvName = `example-visa-${m1(1).slice(0, 7)}.csv`;
  const mapping: CsvMapping = {
    delimiter: ",",
    has_header: true,
    date_column: 0,
    date_format: "YYYY-MM-DD",
    description_column: 1,
    memo_column: null,
    amount: { kind: "debit_credit", debit_column: 2, credit_column: 3 },
    invert_sign: false,
  };
  const parsed = await parseStatementFile(csvName, new TextEncoder().encode(csvText));
  if (parsed.kind !== "csv") throw new Error("expected a CSV statement");
  const statementFile = applyCsvMapping(parsed.table, mapping);
  const plan = await planStatementImport(repos, {
    account_id: visa.id,
    format: "csv",
    source_file: csvName,
    content_hash: parsed.content_hash,
    statement: statementFile.statements[0],
    csv_profile: { header_signature: parsed.table.header_signature, mapping },
  });
  const counterpart: Record<string, [LedgerAccount, string]> = {
    "FRESH MARKET #112": [groceries, "Fresh Market"],
    "CORNER CAFE": [dining, "Corner Cafe"],
    "QUICKFUEL 0457": [fuel, "QuickFuel"],
    "BLUEBIRD BAKERY": [dining, "Bluebird Bakery"],
    "HILLTOP HARDWARE": [household, "Hilltop Hardware"],
  };
  const decisions: Record<string, LineDecision> = {};
  for (const line of plan.lines) {
    if (line.status === "match") continue; // default: link to the hand-entered phone bill
    const hit = line.payee === null ? undefined : counterpart[line.payee];
    if (hit === undefined) throw new Error(`no counterpart for statement line ${line.raw}`);
    decisions[line.line_key] = {
      action: "import",
      counterpart_account_id: hit[0].id,
      payee_name: hit[1],
    };
  }
  const imported = await commitStatementImport(repos, plan, { lines: decisions });

  // ---------------------------------------------------------------- customers + invoices
  const customer = (name: string, rate: number, terms: number, payer: string, email: string) =>
    createCustomer(repos, {
      business_id: biz.id,
      name,
      company: name,
      billing_emails: email,
      default_rate_cents: rate,
      payment_terms_days: terms,
      payer_match: payer,
    });
  const acme = await customer("Acme Co", 125_00, 30, "ACME CO", "ap@acme.example");
  const globex = await customer("Globex Example Inc", 140_00, 15, "GLOBEX", "pay@globex.example");
  const initech = await customer("Initech Demo Ltd", 110_00, 30, "INITECH", "ap@initech.example");
  const umbrella = await customer(
    "Umbrella Sample Corp",
    150_00,
    30,
    "UMBRELLA",
    "ap@umbrella.example",
  );

  const hours = (h: number) => Math.round(h * 1000);
  const invoice = async (
    customerId: number,
    issueDate: string | null,
    lines: { description: string; hours: number; rate: number; kind?: "hourly" | "item" }[],
  ) => {
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: customerId,
      lines: lines.map((l) => ({
        kind: l.kind ?? "hourly",
        description: l.description,
        quantity_milli: hours(l.hours),
        unit_price_cents: l.rate,
        service_date: issueDate,
      })),
    });
    if (issueDate === null) return draft;
    const issued = await issueInvoice(repos, draft.id, { issueDate });
    return markSent(repos, issued.id);
  };

  // Paid in full by a matched bank deposit.
  const inv1 = await invoice(acme.id, dayOf(today, -3, 6), [
    { description: "Discovery workshop", hours: 12, rate: 125_00 },
    { description: "Architecture review", hours: 8, rate: 125_00 },
  ]);
  const dep1 = await income(
    dayOf(today, -2, 2),
    pAcmeAch,
    checking,
    consulting,
    inv1.total_cents,
    "ACH deposit",
  );
  await confirmMatch(repos, {
    transaction_id: dep1.id,
    allocations: [{ invoice_id: inv1.id, amount_cents: inv1.total_cents }],
    rule: "exact",
    confidence: "high",
  });
  const inv2 = await invoice(globex.id, dayOf(today, -2, 3), [
    { description: "Data pipeline build-out", hours: 22.5, rate: 140_00 },
    { description: "Cloud hosting (pass-through)", hours: 1, rate: 240_00, kind: "item" },
  ]);
  const dep2 = await income(
    dayOf(today, -2, 16),
    pGlobexAch,
    checking,
    consulting,
    inv2.total_cents,
    "ACH deposit",
  );
  await confirmMatch(repos, {
    transaction_id: dep2.id,
    allocations: [{ invoice_id: inv2.id, amount_cents: inv2.total_cents }],
    rule: "exact",
    confidence: "high",
  });
  // Issued in date order so invoice numbers ascend with issue dates.
  // Open and overdue.
  await invoice(acme.id, addDays(today, -48), [
    { description: "Support retainer", hours: 10, rate: 125_00 },
    { description: "Integration testing", hours: 6.5, rate: 125_00 },
  ]);
  // Voided.
  const inv6 = await invoice(umbrella.id, addDays(today, -40), [
    { description: "Security assessment", hours: 16, rate: 150_00 },
  ]);
  await voidInvoice(repos, inv6.id, "Issued to the wrong customer contact");
  // Partly paid, not yet due.
  const inv3 = await invoice(initech.id, addDays(today, -20), [
    { description: "Reporting dashboard sprint", hours: 30, rate: 110_00 },
  ]);
  // Partial payment by check, deposited to checking and linked to the invoice (stays Partial).
  const dep3 = await income(
    addDays(today, -4),
    pInitechCheck,
    checking,
    consulting,
    1_500_00,
    "Mobile check deposit",
  );
  await confirmMatch(repos, {
    transaction_id: dep3.id,
    allocations: [{ invoice_id: inv3.id, amount_cents: 1_500_00 }],
    rule: "exact",
    confidence: "high",
  });
  // Open, not yet due.
  await invoice(globex.id, addDays(today, -6), [
    { description: "Pipeline monitoring setup", hours: 14, rate: 140_00 },
  ]);
  // Draft.
  await invoice(initech.id, null, [
    { description: "Quarterly planning session", hours: 4, rate: 110_00 },
  ]);

  // ---------------------------------------------------------------- reconciliations
  /** Natural balance of an account's splits dated on or before `through`. */
  const balanceThrough = async (account: LedgerAccount, through: string) => {
    const r = await file.db.select<{ n: number | null }>(
      `SELECT SUM(s.amount_cents) AS n FROM splits s JOIN transactions t ON t.id = s.transaction_id
        WHERE s.account_id = ? AND t.date <= ?`,
      [account.id, through],
    );
    return naturalBalance(account.type, r[0].n ?? 0);
  };
  // Checking: month -3 reconciled and finished.
  const firstEnd = endOfMonth(today, -3);
  await startOrResume(ledger, checking.id, firstEnd, await balanceThrough(checking, firstEnd));
  for (const c of await listCandidates(ledger, checking.id, { statementDate: firstEnd })) {
    await setCleared(ledger, checking.id, c.transaction_id, true);
  }
  await finish(ledger, checking.id);
  // Checking: month -2 in progress, most lines ticked, two still open.
  const secondEnd = endOfMonth(today, -2);
  await startOrResume(ledger, checking.id, secondEnd, await balanceThrough(checking, secondEnd));
  const leaveOpen = new Set([dayOf(today, -2, 9), dayOf(today, -2, 26)]);
  for (const c of await listCandidates(ledger, checking.id, { statementDate: secondEnd })) {
    if (!leaveOpen.has(c.date)) await setCleared(ledger, checking.id, c.transaction_id, true);
  }

  // ---------------------------------------------------------------- investments (0.32-0.36)
  // One brokerage with two securities (prices on two dates), one metal product with spot
  // prices, and one Roth IRA with a contribution. Everything is invented; the money comes from
  // Sample Bank Savings and dates stay after the reconciled statements above.
  const SH = 1_000_000; // shares and prices are scaled by 10^6
  const brokerage = await createBrokerageAccount(repos, {
    name: "Sample Brokerage",
    kind: "brokerage",
    institution: "Example Securities",
  });
  const exa = await repos.commodities.create({
    kind: "stock",
    name: "Example Corp",
    symbol: "EXA",
  });
  const dix = await repos.commodities.create({
    kind: "etf",
    name: "Demo Index Fund",
    symbol: "DIX",
  });
  const exaHolding = await addHolding(repos, brokerage.account.id, exa.id);
  const dixHolding = await addHolding(repos, brokerage.account.id, dix.id);
  await postTransaction(ledger, {
    date: dayOf(today, -1, 3),
    memo: "Move cash to Sample Brokerage",
    splits: [
      { account_id: savings.id, amount_cents: -7_000_00 },
      { account_id: brokerage.cash.id, amount_cents: 7_000_00 },
    ],
  });
  await recordBuy(repos, {
    holdingAccountId: exaHolding.id,
    date: dayOf(today, -1, 5),
    quantity: 40 * SH,
    costCents: 2_084_00,
  });
  await recordBuy(repos, {
    holdingAccountId: exaHolding.id,
    date: dayOf(today, -1, 12),
    quantity: 25 * SH,
    costCents: 1_375_00,
  });
  await recordBuy(repos, {
    holdingAccountId: dixHolding.id,
    date: dayOf(today, -1, 6),
    quantity: 30 * SH,
    costCents: 3_012_00,
  });
  const quote = async (commodityId: number, date: string, price: number) =>
    repos.prices.upsert({ commodity_id: commodityId, date, price, source: "manual" });
  await quote(exa.id, addDays(today, -9), 54_250_000);
  await quote(exa.id, addDays(today, -2), 56_800_000);
  await quote(dix.id, addDays(today, -9), 101_100_000);
  await quote(dix.id, addDays(today, -2), 102_350_000);

  const safe = await createMetalLocation(repos, { name: "Sample Home Safe" });
  const goldCoin = await createMetalProduct(repos, {
    name: "Sample Gold Coin 1 oz",
    metal: "gold",
    form: "coin",
    finenessPpm: 999_900,
    weightUnit: "troy_oz",
    fineWeight: 1_000_000,
    series: "Demo Eagle",
    mint: "Example Mint",
    country: "Exampleland",
    year: 2024,
  });
  const silverBar = await createMetalProduct(repos, {
    name: "Sample Silver Bar 10 oz",
    metal: "silver",
    form: "bar",
    finenessPpm: 999_000,
    weightUnit: "troy_oz",
    fineWeight: 9_990_000,
  });
  await recordMetalBuy(repos, {
    date: dayOf(today, -1, 8),
    locationId: safe.account.id,
    commodityId: goldCoin.commodity.id,
    quantity: 1,
    costCents: 2_410_00,
    paidFromAccountId: savings.id,
    spotPrice: 2_318_400_000,
  });
  await recordMetalBuy(repos, {
    date: dayOf(today, -1, 9),
    locationId: safe.account.id,
    commodityId: silverBar.commodity.id,
    quantity: 2,
    costCents: 640_00,
    paidFromAccountId: checking.id,
    spotPrice: 29_300_000,
  });
  await setSpotPrice(repos, "gold", { date: addDays(today, -1), price: 2_345_670_000 });
  await setSpotPrice(repos, "silver", { date: addDays(today, -1), price: 30_120_000 });

  const roth = await createBrokerageAccount(repos, {
    name: "Sample Roth IRA",
    kind: "retirement",
    retirementType: "roth_ira",
    institution: "Example Securities",
  });
  await recordContribution(repos, {
    accountId: roth.account.id,
    kind: "personal",
    taxYear: Number(today.slice(0, 4)),
    date: dayOf(today, -1, 15),
    amountCents: 500_00,
    fromAccountId: checking.id,
  });

  // A closed brokerage (hidden, history kept) so Portfolio shows "Closed brokerages" with Reopen.
  const oldBrokerage = await createBrokerageAccount(repos, {
    name: "Old Demo Brokerage",
    kind: "brokerage",
    institution: "Example Securities",
  });
  await closeBrokerageAccount(repos, oldBrokerage.account.id);

  // ---------------------------------------------------------------- one saved Ask chat
  // Stored messages only: the capture opens this chat and never sends a question to a model.
  // The answer's figures come from the imported statement lines above, so they match the book.
  const groceryLines = csvLines.filter(([, desc]) => desc.startsWith("FRESH MARKET"));
  const groceryTotal = groceryLines.reduce((sum, [, , c]) => sum + c, 0);
  const lastMonth = parseIso(m1(1)).toLocaleString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  const dollars = (c: number) => `$${cents(c).replace(/\B(?=(\d{3})+(?!\d))/, ",")}`;
  const chat = await repos.chat.createConversation("Groceries last month", null);
  await repos.chat.appendMessage({
    conversationId: chat.id,
    role: "user",
    content: "How much did I spend on groceries last month?",
  });
  await repos.chat.appendMessage({
    conversationId: chat.id,
    role: "assistant",
    content:
      `You spent **${dollars(groceryTotal)}** on Groceries in ${lastMonth}, across ` +
      `${groceryLines.length} purchases at Fresh Market on the Example Visa card:\n\n` +
      groceryLines.map(([dt, , c]) => `- ${dt}: ${dollars(c)}`).join("\n") +
      `\n\nThey all came from the card statement you imported.`,
  });

  // ---------------------------------------------------------------- data brokers (0.38-0.39)
  // Invented household, sent letters to catalog brokers and stored replies, so the Replies page
  // has something to show without any mailbox. Domains are catalog brokers' or `.test`.
  const privacy = await repos.privacySettings.get();
  await repos.privacySettings.save({ ...privacy, residence_state: "CA" });
  const owner = await repos.privacyMembers.create({
    full_name: "Alex Sample",
    addresses: [{ city: "Springfield", state: "CA", street: null, postal_code: null }],
    emails: ["alex@example.test"],
    consent: "self",
  });
  const relative = await repos.privacyMembers.create({
    full_name: "Jamie Sample",
    addresses: [{ city: "Springfield", state: "CA", street: null, postal_code: null }],
    emails: ["jamie@example.test"],
    consent: "agreed",
  });
  // A broker's mailbox is the catalog's `privacy_email`; a `.test` stand-in only when it has none.
  const mailboxOf = (brokerId: string, domain: string): string =>
    BROKER_CATALOG.find((b) => b.id === brokerId)?.privacy_email ?? `privacy@${domain}`;
  const sentLetter = (memberId: number, brokerId: string, domain: string, daysAgo: number) =>
    repos.privacyLetters.record({
      member_id: memberId,
      broker_id: brokerId,
      recipient: mailboxOf(brokerId, domain),
      subject: "Request to delete personal information",
      legal_basis: "ccpa",
      law_state: "CA",
      state: "sent",
      sent_at: `${addDays(today, -daysAgo)}T15:00:00.000Z`,
      queued_at: `${addDays(today, -daysAgo)}T15:00:00.000Z`,
      due_at: `${addDays(today, 45 - daysAgo)}T15:00:00.000Z`,
    });
  const lSpokeo = await sentLetter(owner.id, "spokeo", "spokeo.com", 9);
  const lWhitepages = await sentLetter(owner.id, "whitepages", "whitepages.com", 9);
  const lRadaris = await sentLetter(relative.id, "radaris", "radaris.com", 8);
  const lIntelius = await sentLetter(relative.id, "intelius", "intelius.com", 8);
  const reply = (
    key: string,
    letter: { id: number; broker_id: string },
    domain: string,
    daysAgo: number,
    subject: string,
    category: "done" | "confirm_link" | "needs_info" | "needs_review",
    decidedBy: "rules" | "model" | "none",
    excerpt: string,
    linkUrl: string | null = null,
  ) =>
    repos.privacyReplies.insertIfNew({
      message_key: key,
      letter_id: letter.id,
      broker_id: letter.broker_id,
      received_at: `${addDays(today, -daysAgo)}T10:30:00.000Z`,
      sender: mailboxOf(letter.broker_id, domain),
      subject,
      category,
      decided_by: decidedBy,
      authenticated: true,
      link_url: linkUrl,
      excerpt,
    });
  await reply(
    "demo-reply-1",
    lSpokeo,
    "spokeo.com",
    5,
    "Your request has been completed",
    "done",
    "rules",
    "We have removed the listing you asked about.",
  );
  await reply(
    "demo-reply-2",
    lWhitepages,
    "whitepages.com",
    4,
    "Please confirm your request",
    "confirm_link",
    "rules",
    "Select the link below to confirm that you sent this request.",
    "https://www.whitepages.com/confirm/demo-token",
  );
  await reply(
    "demo-reply-3",
    lRadaris,
    "radaris.com",
    3,
    "We need more information",
    "needs_info",
    "model",
    "Please tell us which listing you mean so that we can find it.",
  );
  await reply(
    "demo-reply-4",
    lIntelius,
    "intelius.com",
    2,
    "Re: your message",
    "needs_review",
    "none",
    "Thanks for getting in touch. Someone will look at this.",
  );

  // Sightings (0.40): on, with a notice time, and invented listings in each status. No key is
  // stored in the isolated app, so the page lists these under its no-key notice.
  await repos.privacySettings.setSightings(true, `${addDays(today, -10)}T09:00:00Z`);
  const listing = async (
    memberId: number,
    brokerId: string,
    path: string,
    label: "possible" | "likely" | "confirmed",
    status: "seen" | "gone" | "back",
    daysAgo: number,
  ) => {
    const rows = await repos.privacySightings.listFor(memberId);
    const url = `https://www.${brokerId}.com/${path}`;
    await repos.privacySightings.upsertSeen(
      { member_id: memberId, broker_id: brokerId, url, label, status: "seen" },
      `${addDays(today, -daysAgo)}T11:00:00Z`,
    );
    if (status !== "seen") {
      const row = (await repos.privacySightings.listFor(memberId)).find(
        (r) => r.url === url && !rows.some((p) => p.id === r.id),
      );
      if (row === undefined) throw new Error("seeded sighting not found");
      await repos.privacySightings.setStatus(row.id, status);
    }
  };
  await listing(owner.id, "spokeo", "Alex-Sample/CA/Springfield/p100", "confirmed", "gone", 3);
  await listing(owner.id, "whitepages", "name/Alex-Sample/CA/Springfield", "likely", "seen", 1);
  await listing(relative.id, "radaris", "p/Jamie/Sample/", "confirmed", "back", 1);
  await listing(relative.id, "intelius", "people/Jamie-Sample/", "possible", "seen", 1);
  await repos.privacySightings.recordSearch(owner.id, `${addDays(today, -1)}T11:00:00Z`, 2, null);
  await repos.privacySightings.recordSearch(
    relative.id,
    `${addDays(today, -1)}T11:00:00Z`,
    2,
    null,
  );

  const counts = await file.db.select<{ t: number; s: number; i: number }>(
    `SELECT (SELECT COUNT(*) FROM transactions) AS t, (SELECT COUNT(*) FROM splits) AS s,
            (SELECT COUNT(*) FROM invoices) AS i`,
  );
  file.close();
  process.stdout.write(
    `seeded ${bookPath}: ${counts[0].t} transactions, ${counts[0].s} splits, ${counts[0].i} invoices, ` +
      `statement import #${imported.import_id} (${imported.created_count} new, ${imported.linked_count} linked)\n`,
  );
}

main().catch((error: unknown) => {
  process.stderr.write(
    `seed failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
});
