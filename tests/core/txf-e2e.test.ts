/**
 * TXF export reflects committed / undone tax-line proposals, against a real temp book.
 * Tax lines are assigned through a staged `propose_tax_lines` change set (the real agent tool),
 * accepted and committed; the exported totals are compared with sums computed independently here
 * from the seed amounts. Sign rule (src/core/txf.ts, GnuCash taxtxf.scm): export = -(debit-positive
 * sum), so expenses export NEGATIVE and income POSITIVE.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildTxfExport,
  commitChangeSet,
  createAgentToolCatalog,
  decideItems,
  postTransaction,
  undoChangeSet,
  type ChangeSet,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
const GENERATED_ON = "2026-01-15";

interface Book {
  medical: number;
  medicalChild: number;
  charity: number;
  salary: number;
  groceries: number;
  line: Record<"SCH_A_MEDICAL" | "SCH_A_CHARITY_CASH" | "W2_WAGES", number>;
}
let book: Book;

// [date, account key, debit-positive cents]; the counter split is always Checking.
const SEED: [string, "medical" | "medicalChild" | "charity" | "salary" | "groceries", number][] = [
  ["2025-02-10", "medical", 15000],
  ["2025-06-12", "medical", 20000],
  ["2025-03-03", "medicalChild", 4237], // sub-account inherits the parent's tax line
  ["2024-12-30", "medical", 99900], // outside the export year
  ["2026-01-02", "medical", 88800], // outside the export year
  ["2025-04-15", "charity", 10000],
  ["2025-12-20", "charity", 25001],
  ["2025-01-25", "salary", -500000],
  ["2025-02-25", "salary", -500050],
  ["2025-05-05", "groceries", 12345], // never mapped
];

async function sys(role: "root_asset" | "root_expense" | "root_income") {
  const a = await t.repos.ledger.getSystemAccount(role);
  if (a === null) throw new Error(role);
  return a;
}

beforeEach(async () => {
  t = openTestDb();
  const l = t.repos.ledger;
  const checking = await l.insertAccount({
    name: "Checking",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  const exp = (await sys("root_expense")).id;
  const medical = await l.insertAccount({ name: "Medical", type: "EXPENSE", parent_id: exp });
  const medicalChild = await l.insertAccount({
    name: "Dentist",
    type: "EXPENSE",
    parent_id: medical.id,
  });
  const charity = await l.insertAccount({ name: "Charity", type: "EXPENSE", parent_id: exp });
  const groceries = await l.insertAccount({ name: "Groceries", type: "EXPENSE", parent_id: exp });
  const salary = await l.insertAccount({
    name: "Salary",
    type: "INCOME",
    parent_id: (await sys("root_income")).id,
  });
  const rows = await t.db.select<{ id: number; code: string }>("SELECT id, code FROM tax_lines");
  const byCode = (code: string) => (rows.find((r) => r.code === code) as { id: number }).id;
  book = {
    medical: medical.id,
    medicalChild: medicalChild.id,
    charity: charity.id,
    salary: salary.id,
    groceries: groceries.id,
    line: {
      SCH_A_MEDICAL: byCode("SCH_A_MEDICAL"),
      SCH_A_CHARITY_CASH: byCode("SCH_A_CHARITY_CASH"),
      W2_WAGES: byCode("W2_WAGES"),
    },
  };
  for (const [date, key, cents] of SEED) {
    await postTransaction(l, {
      date,
      payee_id: null,
      memo: null,
      splits: [
        { account_id: book[key], amount_cents: cents },
        { account_id: checking.id, amount_cents: -cents },
      ],
    });
  }
});
afterEach(() => t.close());

/** Stage `propose_tax_lines` through the real tool, accept every item and commit. */
async function proposeAndCommit(): Promise<ChangeSet> {
  const tool = createAgentToolCatalog({ sqlToolEnabled: false, proposalsEnabled: true }).find(
    (x) => x.spec.name === "propose_tax_lines",
  );
  if (tool === undefined) throw new Error("propose_tax_lines missing");
  const result = await tool.run(
    {
      title: "Map tax accounts",
      items: [
        { account_id: book.medical, tax_line_id: book.line.SCH_A_MEDICAL },
        { account_id: book.charity, tax_line_id: book.line.SCH_A_CHARITY_CASH },
        { account_id: book.salary, tax_line_id: book.line.W2_WAGES },
      ],
    },
    { repos: t.repos, today: "2026-01-15", sqlTool: null },
  );
  if (!result.ok) throw new Error(result.error.message);
  const { change_set_id } = result.data as { change_set_id: number };
  const staged = (await t.repos.changeSets.get(change_set_id)) as ChangeSet;
  await decideItems(
    t.repos,
    staged.id,
    staged.items.map((i) => ({ item_id: i.id, decision: "accepted" as const })),
  );
  return commitChangeSet(t.repos, staged.id);
}

const exportYear = (year: number, mode: "summary" | "detail" = "summary") =>
  buildTxfExport(t.repos, { tax_year: year, mode, generated_on: GENERATED_ON });

/** Sum of 2025 debit-positive cents on the given accounts, straight from SQL (not from txf.ts). */
async function sql2025(accountIds: number[]): Promise<number> {
  const r = await t.db.select<{ n: number | null }>(
    `SELECT SUM(s.amount_cents) AS n FROM splits s JOIN transactions x ON x.id = s.transaction_id
      WHERE s.account_id IN (${accountIds.map(() => "?").join(",")})
        AND x.date BETWEEN '2025-01-01' AND '2025-12-31'`,
    accountIds,
  );
  return r[0].n ?? 0;
}

describe("TXF export follows committed tax-line proposals", () => {
  it("exports nothing before any proposal is committed", async () => {
    const out = await exportYear(2025);
    expect(out.records).toBe(0);
    expect(out.total_cents_by_code).toEqual({});
    expect(out.text).toMatch(/^V042\r\nAfin-app \d+\.\d+\.\d+\r\nD01\/15\/2026\r\n\^\r\n$/);
  });

  it("totals equal independently computed split sums, expenses negative and income positive", async () => {
    const set = await proposeAndCommit();
    expect(set.status).toBe("committed");

    // Hand-computed from SEED: medical 150.00 + 200.00 + child 42.37; charity 100.00 + 250.01;
    // salary credits 5000.00 + 5000.50.
    const medical2025 = 15000 + 20000 + 4237;
    const charity2025 = 10000 + 25001;
    const salary2025 = -500000 - 500050;
    expect(await sql2025([book.medical, book.medicalChild])).toBe(medical2025);
    expect(await sql2025([book.charity])).toBe(charity2025);
    expect(await sql2025([book.salary])).toBe(salary2025);

    const out = await exportYear(2025);
    expect(out.total_cents_by_code).toEqual({
      SCH_A_MEDICAL: -medical2025,
      SCH_A_CHARITY_CASH: -charity2025,
      W2_WAGES: -salary2025,
    });
    expect(out.records).toBe(3);
    expect(out.skipped).toEqual([]);
    const lines = out.text.split("\r\n");
    expect(lines.slice(0, 4)).toEqual([
      "V042",
      expect.stringMatching(/^Afin-app \d+\.\d+\.\d+$/),
      "D01/15/2026",
      "^",
    ]);
    expect(lines.filter((l) => l.startsWith("TS"))).toHaveLength(3);
    // Summary records for each code, with the exact signed amounts.
    const record = (code: string) => {
      const at = lines.indexOf(`N${code}`);
      return at < 0 ? null : lines.slice(at - 1, at + 5);
    };
    expect(record("484")).toEqual(["TS", "N484", "C1", "L1", "$-392.37", "^"]);
    expect(record("280")).toEqual(["TS", "N280", "C1", "L1", "$-350.01", "^"]);
    expect(record("460")).toEqual(["TS", "N460", "C1", "L1", "$10000.50", "^"]);
    expect(out.text.endsWith("^\r\n")).toBe(true);
    expect(out.text.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    expect(out.text).not.toContain("123.45"); // groceries was never mapped

    // Other years only see their own splits.
    expect((await exportYear(2024)).total_cents_by_code).toEqual({ SCH_A_MEDICAL: -99900 });
    expect((await exportYear(2026)).total_cents_by_code).toEqual({ SCH_A_MEDICAL: -88800 });
  });

  it("detail mode lists each split with its own signed amount and date", async () => {
    await proposeAndCommit();
    const out = await exportYear(2025, "detail");
    const detail = out.text.split("\r\n");
    const dated = detail.filter((l) => l.startsWith("D") && /^D\d{2}\/\d{2}\/\d{4}$/.test(l));
    // 3 medical + 2 charity + 2 salary splits (+ the header date line).
    expect(dated).toHaveLength(8);
    expect(out.records).toBe(7);
    expect(detail.filter((l) => l.startsWith("$")).sort()).toEqual(
      ["$-150.00", "$-42.37", "$-200.00", "$-100.00", "$-250.01", "$5000.00", "$5000.50"].sort(),
    );
  });

  it("undoing the proposal removes those lines from the export", async () => {
    const set = await proposeAndCommit();
    expect((await exportYear(2025)).records).toBe(3);

    expect((await undoChangeSet(t.repos, set.id)).status).toBe("undone");
    const out = await exportYear(2025);
    expect(out.records).toBe(0);
    expect(out.total_cents_by_code).toEqual({});
    expect(out.text).not.toContain("TS");
    expect(await t.db.select("SELECT account_id FROM account_tax_lines")).toEqual([]);
    expect(await exportYear(2024, "detail")).toMatchObject({ records: 0 });
  });
});
