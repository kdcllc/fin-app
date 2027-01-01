/**
 * Business tax flows on the real schema: generated books (tax report vs profit and loss, both
 * bases, nothing lost), two businesses with different forms sharing categories and a personal
 * card, and closing a business bank account. Every name and amount is invented.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  balanceAsOf,
  businessExpenseReport,
  businessProfitLoss,
  businessTaxReport,
  closeAccount,
  confirmMatch,
  createBusiness,
  createCustomer,
  createDraft,
  findDepositContexts,
  getAccountTree,
  issueInvoice,
  listBusinessAccounts,
  listDepositCandidates,
  reopenAccount,
  setBusinessAccounts,
  setBusinessTaxLine,
  setDepositAccounts,
  setTransactionBusiness,
  suggestDepositMatches,
  type AccountSubtype,
  type AccountTreeNode,
  type BusinessTaxReport,
  type Repositories,
} from "../../src/core";
import { accountOptions } from "../../src/pages/account-options";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let repos: Repositories;

beforeEach(() => {
  t = openTestDb();
  repos = t.repos;
});
afterEach(() => t.close());

async function account(
  name: string,
  type: "ASSET" | "LIABILITY" | "INCOME" | "EXPENSE",
  subtype: AccountSubtype | null = null,
): Promise<number> {
  const role = { ASSET: "root_asset", LIABILITY: "root_liability", INCOME: "root_income" }[
    type as "ASSET"
  ];
  const [root] = await t.db.select<{ id: number }>(
    "SELECT id FROM accounts WHERE system_role = ?",
    [role ?? "root_expense"],
  );
  return (await repos.ledger.insertAccount({ name, type, subtype, parent_id: root.id })).id;
}

async function post(date: string, debit: number, credit: number, cents: number): Promise<number> {
  return (
    await repos.ledger.insertTransaction({
      date,
      payee_id: null,
      splits: [
        { account_id: debit, amount_cents: cents },
        { account_id: credit, amount_cents: -cents },
      ],
    })
  ).id;
}

/** Small deterministic generator, so a failing book can be replayed from its seed. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const signedLines = (r: BusinessTaxReport, suffix: string): number =>
  r.lines.reduce(
    (s, l) =>
      l.kind === "income" ? s + (l.line_key.endsWith(suffix) ? -l.total_cents : l.total_cents) : s,
    0,
  );
const sumKind = (r: BusinessTaxReport, kind: "income" | "expense"): number =>
  r.unassigned.filter((u) => u.kind === kind).reduce((s, u) => s + u.total_cents, 0);

describe("tax report and profit and loss agree on generated books (R3)", () => {
  const SEEDS = [11, 23, 37, 41, 59, 61, 73, 89, 97, 101, 113, 127];

  it.each(SEEDS)("seed %i: both bases, every attributed split counted once", async (seed) => {
    const rand = rng(seed);
    const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
    const alpha = (
      await createBusiness(repos, {
        name: "Alpha",
        legal_structure: "sole_proprietor",
        tax_treatment: "schedule_c",
      })
    ).id;
    const beta = (
      await createBusiness(repos, {
        name: "Beta",
        legal_structure: "partnership",
        tax_treatment: "form_1065",
      })
    ).id;
    const bankA = await account("Alpha Bank", "ASSET", "bank");
    const bankB = await account("Beta Bank", "ASSET", "bank");
    const card = await account("Personal Card", "LIABILITY", "credit_card");
    await setBusinessAccounts(repos, alpha, [bankA]);
    await setBusinessAccounts(repos, beta, [bankB]);

    const sales = await account("Sales", "INCOME");
    const fees = await account("Fees", "INCOME");
    const returns = await account("Returns", "INCOME");
    const ads = await account("Ads", "EXPENSE");
    const repairs = await account("Repairs", "EXPENSE");
    const shop = await account("Shop", "EXPENSE");
    const misc = await account("Misc", "EXPENSE");
    const uncategorized = (await repos.ledger.getSystemAccount("uncategorized"))!.id;
    await setBusinessTaxLine(repos, alpha, ads, "schedule_c.advertising");
    await setBusinessTaxLine(repos, alpha, returns, "schedule_c.returns");
    await setBusinessTaxLine(repos, alpha, repairs, "schedule_c.repairs");
    await setBusinessTaxLine(repos, beta, ads, "form_1065.rent");
    await setBusinessTaxLine(repos, beta, repairs, "form_1065.repairs");

    // One invoice each, 400 cents still open, paid by a linked deposit 250 cents too large.
    const invoiced: Record<number, number> = {};
    for (const biz of [alpha, beta]) {
      const customer = await createCustomer(repos, { business_id: biz, name: `Client ${biz}` });
      invoiced[biz] = 1000 + Math.floor(rand() * 50000);
      const draft = await createDraft(repos, {
        business_id: biz,
        customer_id: customer.id,
        lines: [
          {
            kind: "item",
            description: "Work",
            quantity_milli: 1000,
            unit_price_cents: invoiced[biz],
          },
        ],
      });
      await issueInvoice(repos, draft.id, { issueDate: "2026-07-01" });
      const paid = invoiced[biz] - 400;
      const deposit = await post("2026-08-01", biz === alpha ? bankA : bankB, sales, paid + 250);
      await t.db.execute(
        "INSERT INTO invoice_payments (invoice_id, transaction_id, amount_cents, paid_date, source) VALUES (?, ?, ?, '2026-08-01', 'manual')",
        [draft.id, deposit, paid],
      );
    }

    const incomes = [sales, fees, returns];
    const expenses = [ads, repairs, shop, misc, uncategorized];
    const money: Record<number, number[]> = { [alpha]: [0, 0], [beta]: [0, 0] }; // [income, expense]
    const funding = [bankA, bankB, card];
    // One transaction with two categories each: both splits must be counted.
    for (const biz of [alpha, beta]) {
      await repos.ledger.insertTransaction({
        date: "2026-09-01",
        payee_id: null,
        splits: [
          { account_id: ads, amount_cents: 300 },
          { account_id: misc, amount_cents: 200 },
          { account_id: biz === alpha ? bankA : bankB, amount_cents: -500 },
        ],
      });
      money[biz][1] += 500;
    }
    for (let i = 0; i < 40; i += 1) {
      const funded = pick(funding);
      const cents = 100 + Math.floor(rand() * 90000);
      const date = `${pick([2025, 2026, 2026, 2026])}-${String(1 + Math.floor(rand() * 12)).padStart(2, "0")}-15`;
      const isIncome = rand() < 0.4;
      const other = pick(isIncome ? incomes : expenses);
      // Expenses may be refunds, income may be debits (returns), to exercise negative lines.
      const flip = rand() < (other === uncategorized ? 0.5 : 0.15);
      const direction = flip ? -1 : 1;
      const id = isIncome
        ? await post(
            date,
            direction === 1 ? funded : other,
            direction === 1 ? other : funded,
            cents,
          )
        : await post(
            date,
            direction === 1 ? other : funded,
            direction === 1 ? funded : other,
            cents,
          );
      const choice = pick<"auto" | "none" | number>(["auto", "auto", "auto", "none", alpha, beta]);
      if (choice !== "auto") await setTransactionBusiness(repos, id, choice);
      const owner =
        choice === "none" || (choice === "auto" && funded === card)
          ? null
          : choice === "auto"
            ? funded === bankA
              ? alpha
              : beta
            : choice;
      if (owner !== null && date.startsWith("2026")) {
        // Credit-positive income, debit-positive expense, computed without the report code.
        if (isIncome) money[owner][0] += direction * cents;
        else if (flip && other === uncategorized) money[owner][0] += cents;
        else money[owner][1] += direction * cents;
      }
    }

    for (const biz of [alpha, beta]) {
      for (const basis of ["cash", "accrual"] as const) {
        const r = await businessTaxReport(repos, biz, { year: 2026, basis });
        const pl = await businessProfitLoss(repos, biz, { year: 2026, basis });
        const label = `seed ${seed} business ${biz} ${basis}`;
        // The ledger sums worked out above, plus the invoiced amount (less the 400 still open on the cash basis) and the 250 over-payment.
        const invoiceIncome = (basis === "accrual" ? invoiced[biz] : invoiced[biz] - 400) + 250;
        expect(Math.abs(money[biz][0]) + Math.abs(money[biz][1])).toBeGreaterThan(0);
        expect([label, pl.income_cents]).toEqual([label, money[biz][0] + invoiceIncome]);
        expect([label, pl.expense_cents]).toEqual([label, money[biz][1]]);
        expect([label, r.income_cents]).toEqual([label, pl.income_cents]);
        expect([label, r.expense_cents]).toEqual([label, pl.expense_cents]);
        expect([label, r.net_cents]).toEqual([label, pl.profit_cents]);
        // Assigned lines plus unassigned rows account for every cent, none twice, none lost.
        const assignedExpense = r.lines
          .filter((l) => l.kind !== "income")
          .reduce((s, l) => s + l.total_cents, 0);
        expect([label, signedLines(r, ".returns") + sumKind(r, "income")]).toEqual([
          label,
          pl.income_cents,
        ]);
        expect([label, assignedExpense + sumKind(r, "expense")]).toEqual([label, pl.expense_cents]);
        const exp = await businessExpenseReport(repos, biz, 2026);
        expect([label, exp.total_cents]).toEqual([label, pl.expense_cents]);
      }
    }
  });
});

describe("two businesses with different forms (R4)", () => {
  it("keeps lines, totals and the personal card apart", async () => {
    const alpha = (
      await createBusiness(repos, {
        name: "Alpha",
        legal_structure: "sole_proprietor",
        tax_treatment: "schedule_c",
      })
    ).id;
    const beta = (
      await createBusiness(repos, {
        name: "Beta",
        legal_structure: "partnership",
        tax_treatment: "form_1065",
      })
    ).id;
    const bankA = await account("Alpha Bank", "ASSET", "bank");
    const bankB = await account("Beta Bank", "ASSET", "bank");
    const card = await account("Personal Card", "LIABILITY", "credit_card");
    await setBusinessAccounts(repos, alpha, [bankA]);
    await setBusinessAccounts(repos, beta, [bankB]);
    const sales = await account("Sales", "INCOME");
    const repairs = await account("Repairs", "EXPENSE");
    await setBusinessTaxLine(repos, alpha, repairs, "schedule_c.repairs");
    await setBusinessTaxLine(repos, beta, repairs, "form_1065.repairs");

    await post("2026-02-01", bankA, sales, 10000);
    await post("2026-02-02", bankB, sales, 4000);
    await post("2026-03-01", repairs, bankA, 700);
    await post("2026-03-02", repairs, bankB, 300);
    const personal = await post("2026-03-03", repairs, card, 99);

    const ra = await businessTaxReport(repos, alpha, { year: 2026, basis: "cash" });
    const rb = await businessTaxReport(repos, beta, { year: 2026, basis: "cash" });
    expect(ra.lines.find((l) => l.line_key === "schedule_c.repairs")).toMatchObject({
      line: "21",
      total_cents: 700,
    });
    expect(rb.lines.find((l) => l.line_key === "form_1065.repairs")).toMatchObject({
      line: "11",
      total_cents: 300,
    });
    expect([ra.income_cents, ra.expense_cents]).toEqual([10000, 700]);
    expect([rb.income_cents, rb.expense_cents]).toEqual([4000, 300]);
    expect(ra.lines.some((l) => l.line_key.startsWith("form_1065"))).toBe(false);
    expect(rb.lines.some((l) => l.line_key.startsWith("schedule_c"))).toBe(false);

    // The personal card belongs to nobody until it is assigned, then to that business only.
    await setTransactionBusiness(repos, personal, beta);
    const rb2 = await businessTaxReport(repos, beta, { year: 2026, basis: "cash" });
    const ra2 = await businessTaxReport(repos, alpha, { year: 2026, basis: "cash" });
    expect(rb2.expense_cents).toBe(399);
    expect(rb2.lines.find((l) => l.line_key === "form_1065.repairs")?.total_cents).toBe(399);
    expect(ra2.expense_cents).toBe(700);
  });
});

describe("closing a business bank account (R5)", () => {
  it("changes nothing in balances, reports or matching, and hides then restores the account", async () => {
    const biz = (
      await createBusiness(repos, {
        name: "Alpha",
        legal_structure: "sole_proprietor",
        tax_treatment: "schedule_c",
      })
    ).id;
    const bank = await account("Alpha Bank", "ASSET", "bank");
    const income = await account("Sales", "INCOME");
    const supplies = await account("Supplies", "EXPENSE");
    await setBusinessAccounts(repos, biz, [bank]);
    await setDepositAccounts(repos, biz, [bank]);
    await setBusinessTaxLine(repos, biz, supplies, "schedule_c.advertising");
    const customer = await createCustomer(repos, { business_id: biz, name: "Globex" });

    const invoice = async (cents: number, issueDate: string) =>
      issueInvoice(
        repos,
        (
          await createDraft(repos, {
            business_id: biz,
            customer_id: customer.id,
            lines: [
              { kind: "item", description: "Work", quantity_milli: 1000, unit_price_cents: cents },
            ],
          })
        ).id,
        { issueDate },
      );
    await invoice(5000, "2026-02-02");
    const linkedDeposit = await post("2026-02-10", bank, income, 5000);
    const [first] = await suggestDepositMatches(repos, biz);
    expect(first.transaction_id).toBe(linkedDeposit);
    await confirmMatch(repos, first);
    await invoice(7000, "2026-03-01");
    const openDeposit = await post("2026-03-05", bank, income, 7000);
    await post("2026-03-06", supplies, bank, 1250);

    const snapshot = async () => ({
      balance: await balanceAsOf(repos.ledger, bank, "2026-12-31"),
      rolled: (
        await getAccountTree(repos.ledger, { asOf: "2026-12-31", includeArchived: true })
      ).map((node) => node.rolled_up_balance_cents),
      cash: await businessProfitLoss(repos, biz, { year: 2026, basis: "cash" }),
      accrual: await businessProfitLoss(repos, biz, { year: 2026, basis: "accrual" }),
      tax: await businessTaxReport(repos, biz, { year: 2026, basis: "cash" }),
      expenses: await businessExpenseReport(repos, biz, 2026),
      accounts: await listBusinessAccounts(repos, biz),
      deposits: await listDepositCandidates(repos, biz, { includeIgnored: true }),
      suggestions: await suggestDepositMatches(repos, biz),
      linked: await findDepositContexts(repos, linkedDeposit),
      open: await findDepositContexts(repos, openDeposit),
    });
    const names = (nodes: AccountTreeNode[]): string[] =>
      nodes.flatMap((n) => [n.account.name, ...names(n.children)]);
    const openTree = async () => names(await getAccountTree(repos.ledger, { asOf: "2026-12-31" }));
    const pickers = async () =>
      accountOptions(await repos.ledger.listAccounts()).map((o) => o.label);

    const before = await snapshot();
    expect(before.balance).toBe(5000 + 7000 - 1250);
    expect(before.suggestions.length).toBe(1);
    expect(before.linked[0]).toBeDefined();
    expect(await openTree()).toContain("Alpha Bank");
    expect(await pickers()).toContain("Alpha Bank");

    await closeAccount(repos, bank);

    const closed = await snapshot();
    expect(closed).toEqual(before);
    expect(await openTree()).not.toContain("Alpha Bank");
    expect(await pickers()).not.toContain("Alpha Bank");
    expect(await pickers()).toContain("Sales");
    expect((await repos.ledger.getAccount(bank))?.archived).toBe(true);

    await reopenAccount(repos, bank);
    expect(await snapshot()).toEqual(before);
    expect(await openTree()).toContain("Alpha Bank");
    expect(await pickers()).toContain("Alpha Bank");
  });
});
