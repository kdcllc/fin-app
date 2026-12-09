import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  StatementImportError,
  StatementParseError,
  commitStatementImport,
  listStatementImports,
  parseStatementFile,
  planStatementImport,
  undoStatementImport,
  type AccountStatement,
  type LedgerAccount,
  type PdfGateResult,
  type PdfImportMeta,
  type StatementLine,
} from "../../src/core";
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

function meta(checks: PdfGateResult): PdfImportMeta {
  return {
    method: "ocr",
    opening_balance_cents: 99500,
    opening_balance_date: "2024-01-01",
    checks,
  };
}

function planPdf(checks: PdfGateResult | undefined) {
  return planStatementImport(t.repos, {
    account_id: checking.id,
    format: "pdf",
    source_file: "jan.pdf",
    content_hash: "pdfhash",
    statement: statement(),
    ...(checks ? { pdf: meta(checks) } : {}),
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
    expect(JSON.parse(summary.checks_json ?? "null")).toEqual(OK_GATE);
    expect(await count("transactions")).toBe(2);

    const u = await undoStatementImport(t.repos, r.import_id);
    expect(u.deleted_transactions).toBe(2);
    expect(await count("transactions")).toBe(0);
  });

  it("refuses a gate-failed plan with the exact message and writes nothing", async () => {
    const p = await planPdf(BAD_GATE);
    const msg = "This PDF statement did not pass its balance checks and cannot be imported.";
    await expect(commitStatementImport(t.repos, p, { lines: {} })).rejects.toThrow(msg);
    await expect(commitStatementImport(t.repos, p, { lines: {} })).rejects.toBeInstanceOf(
      StatementImportError,
    );
    expect(await count("statement_imports")).toBe(0);
    expect(await count("transactions")).toBe(0);
  });

  it("refuses a pdf plan with no gate meta at all", async () => {
    const p = await planPdf(undefined);
    await expect(commitStatementImport(t.repos, p, { lines: {} })).rejects.toThrow(
      /did not pass its balance checks/,
    );
    expect(await count("statement_imports")).toBe(0);
  });

  it("re-planning a committed PDF marks its lines already_imported", async () => {
    await commitStatementImport(t.repos, await planPdf(OK_GATE), { lines: {} });
    const again = await planPdf(OK_GATE);
    expect(again.lines.map((l) => l.status)).toEqual(["already_imported", "already_imported"]);
  });
});
