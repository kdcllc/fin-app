/**
 * PDF statement fixtures end to end: each committed `*.runs.json` text dump goes through the real
 * TS parser (`parsePdfText`) and must equal its `*.expected.json`; then fixture -> plan -> commit
 * against a real temp book (better-sqlite3 + production migrations) -> re-import -> undo -> re-import.
 * Expected values are read from the committed fixtures, never from the parser under test.
 */
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  StatementImportError,
  commitStatementImport,
  parsePdfText,
  planStatementImport,
  undoStatementImport,
  type LedgerAccount,
  type PdfParseOutcome,
  type PdfTextDocument,
  type StatementImportPlan,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const DIR = "tests/fixtures/statements/pdf";

interface Expected {
  sign: 1 | -1;
  period_start: string;
  period_end: string;
  opening_cents: number;
  closing_cents: number;
  gate_ok: boolean;
  lines: { date: string; amount_cents: number; payee: string }[];
}

const readJson = <T>(file: string): T => JSON.parse(readFileSync(`${DIR}/${file}`, "utf8")) as T;
const loadDoc = (name: string) => readJson<PdfTextDocument>(`${name}.runs.json`);
const loadExpected = (name: string) => readJson<Expected>(`${name}.expected.json`);
const parse = (name: string) => parsePdfText(loadDoc(name), {});

const ALL = readdirSync(DIR)
  .filter((f) => f.endsWith(".runs.json"))
  .map((f) => f.slice(0, -".runs.json".length))
  .sort();
const TEXT = ALL.filter((n) => loadDoc(n).has_text_layer);
const SCANS = ALL.filter((n) => !loadDoc(n).has_text_layer);

/** The statement of an outcome that must carry one. */
function statementOf(outcome: PdfParseOutcome) {
  if (outcome.statement === null) throw new Error(`no statement (${outcome.status})`);
  return outcome.statement;
}

const DATE_LIKE = /\b\d{1,2}\/\d{1,2}\b|\b[A-Z][a-z]{2} \d{1,2}\b|\b\d{4}-\d{2}-\d{2}\b/;
const MONEY_LIKE = /\(?-?\$?\d{1,3}(?:,\d{3})*\.\d{2}\)?|\b\d+\.\d{2}\b/;

describe("PDF fixtures parse to their expected results", () => {
  it("discovers the committed fixture set (precondition)", () => {
    expect(TEXT).toEqual([
      "bank-columns",
      "bank-columns-bad-total",
      "bank-columns-multipage",
      "bank-signed",
      "card",
    ]);
    expect(SCANS).toEqual(["bank-columns-scan", "card-scan"]);
  });

  it.each(TEXT)("%s: lines, signs, period, balances and gate equal expected.json", (name) => {
    const expected = loadExpected(name);
    const outcome = parse(name);
    const statement = statementOf(outcome);

    expect(
      statement.lines.map((l) => ({
        date: l.date,
        amount_cents: l.amount_cents,
        payee: l.payee,
      })),
    ).toEqual(expected.lines);
    expect(statement.period_start).toBe(expected.period_start);
    expect(statement.period_end).toBe(expected.period_end);
    // Cards store balances as amounts owed; the statement carries them as a signed ledger balance.
    expect(statement.opening_balance?.amount_cents).toBe(expected.sign * expected.opening_cents);
    expect(statement.ledger_balance?.amount_cents).toBe(expected.sign * expected.closing_cents);
    expect(outcome.layout?.sign).toBe(expected.sign === 1 ? "bank" : "card");
    expect(outcome.status === "ok").toBe(expected.gate_ok);
    expect(outcome.gate?.ok).toBe(expected.gate_ok);
    expect(outcome.content_hash).toBe(loadDoc(name).sha256);

    // Independent of the gate code: opening + sign * sum(lines) == closing for every gate_ok fixture.
    const sum = expected.lines.reduce((s, l) => s + l.amount_cents, 0);
    expect(expected.opening_cents + expected.sign * sum === expected.closing_cents).toBe(
      expected.gate_ok,
    );
  });

  it("bank-columns-bad-total fails only balance_equation, naming the $0.01 difference", () => {
    const outcome = parse("bank-columns-bad-total");
    expect(outcome.status).toBe("gate_failed");
    const failed = outcome.gate?.checks.filter((c) => !c.ok) ?? [];
    expect(failed.map((c) => c.id)).toEqual(["balance_equation"]);
    expect(failed[0].detail).toContain("off by 0.01");
    expect(outcome.gate?.checks.map((c) => c.id).sort()).toEqual([
      "balance_equation",
      "coverage",
      "period",
      "running_balance",
    ]);
    // Lines are still parsed fully; only the total is wrong.
    expect(statementOf(outcome).lines).toHaveLength(14);
  });

  it("multipage finds the row below the page-1 footer and the rows of page 2", () => {
    const doc = loadDoc("bank-columns-multipage");
    // Precondition: the fee row is physically below the "Page 1 of 2" footer run.
    const page1 = doc.pages[0].runs;
    const footer = page1.find((r) => r.text === "Page 1 of 2");
    const fee = page1.find((r) => r.text === "MONTHLY SERVICE FEE");
    expect(footer).toBeDefined();
    expect(fee).toBeDefined();
    expect(fee!.y).toBeGreaterThan(footer!.y);

    const lines = statementOf(parse("bank-columns-multipage")).lines;
    expect(lines.find((l) => l.payee === "MONTHLY SERVICE FEE")).toMatchObject({
      date: "2025-03-19",
      amount_cents: -1200,
    });
    expect(lines.find((l) => l.payee === "ACH DEPOSIT REFUND")).toMatchObject({
      date: "2025-03-21",
      amount_cents: 8999,
    });
    expect(lines).toHaveLength(14);
  });

  it("scans have no text layer and report no_text_layer without a statement", () => {
    for (const name of SCANS) {
      const outcome = parse(name);
      expect(outcome.status).toBe("no_text_layer");
      expect(outcome.statement).toBeNull();
      // The scan's expected.json is its text twin's (what OCR is meant to recover).
      expect(loadExpected(name).lines).toEqual(loadExpected(name.replace("-scan", "")).lines);
    }
  });

  it("no gate_ok fixture leaves a date- or money-like line unparsed", () => {
    const ok = TEXT.filter((n) => loadExpected(n).gate_ok);
    expect(ok.length).toBeGreaterThanOrEqual(4);
    for (const name of ok) {
      const outcome = parse(name);
      expect(outcome.status).toBe("ok");
      const risky = outcome.unparsed.filter((u) => DATE_LIKE.test(u.raw) || MONEY_LIKE.test(u.raw));
      expect({ name, risky }).toEqual({ name, risky: [] });
    }
  });
});

describe("PDF fixture -> plan -> commit -> re-import -> undo", () => {
  let t: TestDb;
  let checking: LedgerAccount;
  let card: LedgerAccount;

  beforeEach(async () => {
    t = openTestDb();
    const root = async (role: "root_asset" | "root_liability") => {
      const a = await t.repos.ledger.getSystemAccount(role);
      if (a === null) throw new Error(role);
      return a;
    };
    checking = await t.repos.ledger.insertAccount({
      name: "Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: (await root("root_asset")).id,
    });
    card = await t.repos.ledger.insertAccount({
      name: "Visa",
      type: "LIABILITY",
      subtype: "credit_card",
      parent_id: (await root("root_liability")).id,
    });
  });
  afterEach(() => t.close());

  async function planFor(name: string, account: LedgerAccount): Promise<StatementImportPlan> {
    const outcome = parse(name);
    const statement = statementOf(outcome);
    if (outcome.gate === null || statement.opening_balance == null) throw new Error("no gate");
    return planStatementImport(t.repos, {
      account_id: account.id,
      format: "pdf",
      source_file: `${name}.pdf`,
      content_hash: outcome.content_hash,
      statement,
      pdf: {
        method: outcome.method,
        opening_balance_cents: statement.opening_balance.amount_cents,
        opening_balance_date: statement.opening_balance.date,
        checks: outcome.gate,
      },
    });
  }

  async function rawSum(accountId: number): Promise<number> {
    const r = await t.db.select<{ n: number | null }>(
      "SELECT SUM(amount_cents) AS n FROM splits WHERE account_id = ?",
      [accountId],
    );
    return r[0].n ?? 0;
  }

  async function txnCount(): Promise<number> {
    const r = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM transactions");
    return r[0].n;
  }

  const sumOf = (name: string) => loadExpected(name).lines.reduce((s, l) => s + l.amount_cents, 0);

  it("bank fixture: plan lists every expected line as new, commit posts exact cents", async () => {
    const expected = loadExpected("bank-columns");
    const plan = await planFor("bank-columns", checking);
    expect(plan.format).toBe("pdf");
    expect(plan.lines.map((l) => [l.date, l.amount_cents, l.payee, l.status])).toEqual(
      expected.lines.map((l) => [l.date, l.amount_cents, l.payee, "new"]),
    );

    const result = await commitStatementImport(t.repos, plan, { lines: {} });
    expect(result).toMatchObject({ created_count: 14, linked_count: 0, skipped_count: 0 });
    expect(await txnCount()).toBe(14);
    expect(await rawSum(checking.id)).toBe(sumOf("bank-columns"));
    // The book balance reproduces the statement: opening + sum == closing.
    expect(expected.opening_cents + (await rawSum(checking.id))).toBe(expected.closing_cents);
  });

  it("card fixture: liability splits carry the fixture's signed cents", async () => {
    const expected = loadExpected("card");
    const plan = await planFor("card", card);
    await commitStatementImport(t.repos, plan, { lines: {} });
    expect(await rawSum(card.id)).toBe(sumOf("card"));
    // Amount owed = opening owed - sum (charges negative): the card's closing balance.
    expect(expected.opening_cents - (await rawSum(card.id))).toBe(expected.closing_cents);
  });

  it("second import of the same file marks every line already_imported and posts nothing", async () => {
    const first = await planFor("bank-columns", checking);
    await commitStatementImport(t.repos, first, { lines: {} });

    const again = await planFor("bank-columns", checking);
    expect(again.lines).toHaveLength(14);
    expect(again.lines.every((l) => l.status === "already_imported")).toBe(true);
    const result = await commitStatementImport(t.repos, again, { lines: {} });
    expect(result).toMatchObject({ created_count: 0, skipped_count: 14 });
    expect(await txnCount()).toBe(14);
  });

  it("the multipage twin overlaps the single-page import line for line", async () => {
    await commitStatementImport(t.repos, await planFor("bank-columns", checking), { lines: {} });
    const overlap = await planFor("bank-columns-multipage", checking);
    expect(overlap.lines.every((l) => l.status === "already_imported")).toBe(true);
  });

  it("a gate-failed PDF cannot be committed and writes nothing", async () => {
    const outcome = parse("bank-columns-bad-total");
    const statement = statementOf(outcome);
    if (outcome.gate === null || statement.opening_balance == null) throw new Error("no gate");
    const plan = await planStatementImport(t.repos, {
      account_id: checking.id,
      format: "pdf",
      source_file: "bank-columns-bad-total.pdf",
      content_hash: outcome.content_hash,
      statement,
      pdf: {
        method: "text",
        opening_balance_cents: statement.opening_balance.amount_cents,
        opening_balance_date: statement.opening_balance.date,
        checks: outcome.gate,
      },
    });
    await expect(commitStatementImport(t.repos, plan, { lines: {} })).rejects.toBeInstanceOf(
      StatementImportError,
    );
    expect(await txnCount()).toBe(0);
  });

  it("after undo, an overlapping re-import (the multipage file) recreates every transaction", async () => {
    const first = await commitStatementImport(t.repos, await planFor("bank-columns", checking), {
      lines: {},
    });
    expect(await txnCount()).toBe(14);

    expect(await undoStatementImport(t.repos, first.import_id)).toEqual({
      deleted_transactions: 14,
      restored_links: 0,
    });
    expect(await txnCount()).toBe(0);
    expect(await rawSum(checking.id)).toBe(0);

    const overlap = await planFor("bank-columns-multipage", checking);
    expect(overlap.lines.every((l) => l.status === "new")).toBe(true);
    const result = await commitStatementImport(t.repos, overlap, { lines: {} });
    expect(result).toMatchObject({ created_count: 14, skipped_count: 0 });
    expect(await txnCount()).toBe(14);
    expect(await rawSum(checking.id)).toBe(sumOf("bank-columns-multipage"));
  });
});
