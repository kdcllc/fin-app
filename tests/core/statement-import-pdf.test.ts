import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  StatementImportError,
  StatementParseError,
  commitStatementImport,
  listStatementImports,
  parsePdfText,
  parseStatementFile,
  planStatementImport,
  undoStatementImport,
  type AccountStatement,
  type LedgerAccount,
  type PdfGateResult,
  type StatementLine,
} from "../../src/core";
import type { PdfImportMeta } from "../../src/core/statement-types";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let checking: LedgerAccount;
let groceries: LedgerAccount;

const OK_GATE: PdfGateResult = {
  ok: true,
  checks: [
    { id: "balance_equation", ok: true, detail: "ok" },
    { id: "running_balance", ok: true, detail: "ok" },
    { id: "coverage", ok: true, detail: "ok" },
    { id: "period", ok: true, detail: "ok" },
  ],
};
const BAD_GATE: PdfGateResult = {
  ok: false,
  checks: [{ id: "balance_equation", ok: false, detail: "off by 100" }, ...OK_GATE.checks.slice(1)],
};
const REFUSAL =
  'This PDF statement did not pass its balance checks. Tick "I checked these lines against my statement" to import it.';
const COVERAGE_GATE: PdfGateResult = {
  ok: false,
  checks: OK_GATE.checks.map((c) =>
    c.id === "coverage" ? { ...c, ok: false, detail: "2 unread items" } : c,
  ),
};

function line(key: string, date: string, cents: number, payee: string): StatementLine {
  return {
    line_key: key,
    date,
    amount_cents: cents,
    payee,
    memo: null,
    check_number: null,
    raw: key,
  };
}

function statement(): AccountStatement {
  return {
    key: null,
    currency: "USD",
    period_start: "2024-01-01",
    period_end: "2024-01-31",
    ledger_balance: { amount_cents: 97500, date: "2024-01-31" },
    lines: [
      line("pdf:2024-01-05:-2500:aaaaaaaa:0", "2024-01-05", -2500, "Store"),
      line("pdf:2024-01-09:500:bbbbbbbb:0", "2024-01-09", 500, "Refund"),
    ],
    unparsed: [],
  };
}

function meta(checks: PdfGateResult, extra: Partial<PdfImportMeta> = {}): PdfImportMeta {
  return {
    method: "ocr",
    opening_balance_cents: 99500,
    opening_balance_date: "2024-01-01",
    checks,
    ...extra,
  };
}

function planPdf(checks: PdfGateResult | undefined, extra: Partial<PdfImportMeta> = {}) {
  return planStatementImport(t.repos, {
    account_id: checking.id,
    format: "pdf",
    source_file: "jan.pdf",
    content_hash: "pdfhash",
    statement: statement(),
    ...(checks ? { pdf: meta(checks, extra) } : {}),
  });
}

async function count(table: string): Promise<number> {
  return (await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))[0].n;
}

beforeEach(async () => {
  t = openTestDb();
  const l = t.repos.ledger;
  const assetRoot = await l.getSystemAccount("root_asset");
  const expRoot = await l.getSystemAccount("root_expense");
  if (!assetRoot || !expRoot) throw new Error("roots");
  checking = await l.insertAccount({
    name: "Chk",
    type: "ASSET",
    subtype: "bank",
    parent_id: assetRoot.id,
  });
  groceries = await l.insertAccount({ name: "Groceries", type: "EXPENSE", parent_id: expRoot.id });
});

afterEach(() => t.close());

describe("PDF statements through statement-import", () => {
  it("parseStatementFile refuses .pdf names (any case) with the routing message", async () => {
    for (const name of ["a.pdf", "A.PDF"]) {
      await expect(parseStatementFile(name, new Uint8Array([1, 2, 3]))).rejects.toThrow(
        "PDF statements are imported through the PDF path.",
      );
    }
    await expect(parseStatementFile("a.pdf", new Uint8Array())).rejects.toBeInstanceOf(
      StatementParseError,
    );
  });

  it("plan passes pdf meta through; OFX/CSV plans carry none", async () => {
    const p = await planPdf(OK_GATE);
    expect(p.format).toBe("pdf");
    expect(p.pdf).toEqual(meta(OK_GATE));
    expect(p.lines.map((l) => l.status)).toEqual(["new", "new"]);
    const noMeta = await planPdf(undefined);
    expect("pdf" in noMeta).toBe(false);
  });

  it("commit persists opening balance, method and checks; undo reverses", async () => {
    const p = await planPdf(OK_GATE);
    const r = await commitStatementImport(t.repos, p, {
      lines: {
        "pdf:2024-01-05:-2500:aaaaaaaa:0": {
          action: "import",
          counterpart_account_id: groceries.id,
          payee_name: "Store",
        },
        "pdf:2024-01-09:500:bbbbbbbb:0": {
          action: "import",
          counterpart_account_id: groceries.id,
          payee_name: "Refund",
        },
      },
    });
    expect(r).toMatchObject({ created_count: 2, skipped_count: 0 });
    const [summary] = await listStatementImports(t.repos, checking.id);
    expect(summary).toMatchObject({
      format: "pdf",
      opening_balance_cents: 99500,
      opening_balance_date: "2024-01-01",
      extraction_method: "ocr",
      period_start: "2024-01-01",
      period_end: "2024-01-31",
    });
    expect(JSON.parse(summary.checks_json ?? "null")).toEqual({
      ...OK_GATE,
      confirmed_by_user: false,
    });
    expect(await count("transactions")).toBe(2);

    const u = await undoStatementImport(t.repos, r.import_id);
    expect(u.deleted_transactions).toBe(2);
    expect(await count("transactions")).toBe(0);
  });

  it("refuses a gate-failed plan with the exact message and writes nothing", async () => {
    const p = await planPdf(BAD_GATE);
    await expect(commitStatementImport(t.repos, p, { lines: {} })).rejects.toThrow(REFUSAL);
    await expect(commitStatementImport(t.repos, p, { lines: {} })).rejects.toBeInstanceOf(
      StatementImportError,
    );
    expect(await count("statement_imports")).toBe(0);
    expect(await count("transactions")).toBe(0);
  });

  it("refuses a pdf plan with no gate meta at all", async () => {
    const p = await planPdf(undefined);
    await expect(commitStatementImport(t.repos, p, { lines: {} })).rejects.toThrow(REFUSAL);
    expect(await count("statement_imports")).toBe(0);
  });

  it("commits a plan whose coverage fails but whose balance equation passes", async () => {
    const p = await planPdf(COVERAGE_GATE);
    const r = await commitStatementImport(t.repos, p, { lines: {} });
    expect(r.created_count).toBe(2);
    const [summary] = await listStatementImports(t.repos, checking.id);
    expect(JSON.parse(summary.checks_json ?? "null")).toEqual({
      ...COVERAGE_GATE,
      confirmed_by_user: false,
    });
  });

  it("refuses a failing balance equation when confirmed_by_user is false", async () => {
    const p = await planPdf(BAD_GATE, { confirmed_by_user: false });
    await expect(commitStatementImport(t.repos, p, { lines: {} })).rejects.toThrow(REFUSAL);
    expect(await count("statement_imports")).toBe(0);
  });

  it("commits a failing balance equation after the user's confirmation and stores it", async () => {
    const p = await planPdf(BAD_GATE, { confirmed_by_user: true });
    const r = await commitStatementImport(t.repos, p, { lines: {} });
    expect(r.created_count).toBe(2);
    const [summary] = await listStatementImports(t.repos, checking.id);
    expect(summary.checks_json).toContain('"confirmed_by_user":true');
    expect(JSON.parse(summary.checks_json ?? "null")).toEqual({
      ...BAD_GATE,
      confirmed_by_user: true,
    });
    expect(summary.opening_balance_cents).toBe(99500);
  });

  it("commits a confirmed plan with no opening balance and stores NULL", async () => {
    const p = await planPdf(BAD_GATE, {
      opening_balance_cents: null,
      opening_balance_date: null,
      confirmed_by_user: true,
    });
    expect(p.pdf?.opening_balance_cents).toBeNull();
    await commitStatementImport(t.repos, p, { lines: {} });
    const [summary] = await listStatementImports(t.repos, checking.id);
    expect(summary.opening_balance_cents).toBeNull();
    expect(summary.opening_balance_date).toBeNull();
    expect(await count("transactions")).toBe(2);
  });

  it("re-planning a committed PDF marks its lines already_imported", async () => {
    await commitStatementImport(t.repos, await planPdf(OK_GATE), { lines: {} });
    const again = await planPdf(OK_GATE);
    expect(again.lines.map((l) => l.status)).toEqual(["already_imported", "already_imported"]);
  });

  describe("check numbers read from descriptions", () => {
    const rows = [
      ["2024-01-05", -2500, "CHECK 1042"],
      ["2024-01-06", -1000, "1043*"],
      ["2024-01-07", -1500, "CHECKCARD PURCHASE EXAMPLE STORE"],
      ["2024-01-08", 5500, "Check deposit 55"],
    ] as const;
    const pdfStatement = (
      lines: readonly (readonly [string, number, string])[],
    ): AccountStatement => ({
      ...statement(),
      lines: lines.map(([date, cents, payee], i) =>
        line(`pdf:${date}:${cents}:0000000${i}:0`, date, cents, payee),
      ),
      // The commit re-works the balance equation, so the closing balance must follow the lines.
      ledger_balance: {
        amount_cents: 99500 + lines.reduce((sum, l) => sum + l[1], 0),
        date: "2024-01-31",
      },
    });
    const planFor = (
      lines: readonly (readonly [string, number, string])[],
      accountId = checking.id,
    ) =>
      planStatementImport(t.repos, {
        account_id: accountId,
        format: "pdf",
        source_file: "jan.pdf",
        content_hash: "pdfhash",
        statement: pdfStatement(lines),
        pdf: meta(OK_GATE),
      });

    it("fills 1042 and 1043 and leaves a check card and a deposit alone, then stores them", async () => {
      const p = await planFor(rows);
      expect(p.lines.map((l) => l.check_number)).toEqual(["1042", "1043", null, null]);
      expect(p.lines.map((l) => l.payee)).toEqual(rows.map((r) => r[2]));
      await commitStatementImport(t.repos, p, { lines: {} });
      const stored = await t.db.select<{ memo: string | null; check_number: string | null }>(
        "SELECT memo, check_number FROM transactions ORDER BY date",
      );
      expect(stored).toEqual([
        { memo: null, check_number: "1042" },
        { memo: null, check_number: "1043" },
        { memo: null, check_number: null },
        { memo: null, check_number: null },
      ]);
    });

    it("fills nothing on a credit card account", async () => {
      const l = t.repos.ledger;
      const liabilityRoot = await l.getSystemAccount("root_liability");
      if (!liabilityRoot) throw new Error("root");
      const card = await l.insertAccount({
        name: "Card",
        type: "LIABILITY",
        subtype: "credit_card",
        parent_id: liabilityRoot.id,
      });
      const p = await planFor(rows, card.id);
      expect(p.lines.map((l2) => l2.check_number)).toEqual([null, null, null, null]);
    });

    it("gives a money-in line none, and the number once it is money out", async () => {
      const incoming = await planFor([["2024-01-09", 4400, "CHECK 1044"]]);
      expect(incoming.lines[0].check_number).toBeNull();
      const switched = await planFor([["2024-01-09", -4400, "CHECK 1044"]]);
      expect(switched.lines[0].check_number).toBe("1044");
    });

    it("never adds the number to the memo of a line whose number came from its description", async () => {
      const p = await planFor([["2024-01-05", -2500, "CHECK 1042"]]);
      await commitStatementImport(t.repos, p, { lines: {} });
      const [row] = await t.db.select<{ memo: string | null }>("SELECT memo FROM transactions");
      expect(row.memo).toBeNull();
    });
  });

  it("keeps the PDF line key recorded before the change, and recognises a record under it", async () => {
    const run = (text: string, x: number, y: number) => ({
      text,
      x,
      y,
      width: text.length * 6,
      height: 10,
      font_size: 10,
    });
    const runs = [
      run("First Example Bank", 40, 40),
      run("Statement Period 01/01/2024 - 01/31/2024", 40, 80),
      run("Beginning Balance", 120, 120),
      run("1,000.00", 480, 120),
      run("Date", 40, 150),
      run("Description", 120, 150),
      run("Debit", 330, 150),
      run("Credit", 400, 150),
      run("Balance", 480, 150),
      run("01/05/2024", 40, 170),
      run("CHECK 1042", 120, 170),
      run("45.00", 335, 170),
      run("955.00", 480, 170),
      run("Ending Balance", 120, 230),
      run("955.00", 480, 230),
    ];
    const out = parsePdfText(
      {
        page_count: 1,
        pages: [{ index: 0, width: 612, height: 792, runs }],
        has_text_layer: true,
        sha256: "ab".repeat(32),
      },
      {},
    );
    if (out.status !== "ok") throw new Error(out.status);
    // Recorded from the code before the check column existed.
    expect(out.statement.lines.map((l) => l.line_key)).toEqual(["pdf:2024-01-05:-4500:1e50ed66:0"]);
    await commitStatementImport(
      t.repos,
      await planStatementImport(t.repos, {
        account_id: checking.id,
        format: "pdf",
        source_file: "jan.pdf",
        content_hash: "pdfhash",
        statement: out.statement,
        pdf: meta(OK_GATE, { opening_balance_cents: 100000 }),
      }),
      { lines: {} },
    );
    const again = await planStatementImport(t.repos, {
      account_id: checking.id,
      format: "pdf",
      source_file: "jan.pdf",
      content_hash: "pdfhash",
      statement: out.statement,
      pdf: meta(OK_GATE),
    });
    expect(again.lines.map((l) => [l.status, l.check_number])).toEqual([
      ["already_imported", "1042"],
    ]);
    const [row] = await t.db.select<{ check_number: string | null }>(
      "SELECT check_number FROM transactions",
    );
    expect(row.check_number).toBe("1042");
  });
});
