/** Several bills for one payee and month: a second statement never overwrites the first. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import { indexLibraryBillFile, storeBillDocument } from "../../src/bill-library";
import { chooseBillForDocument, type Bill, type BillMonthEntry } from "../../src/core";
import { executeBillAction } from "../../src/core/bill-actions";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let nextSha = 0;

function entry(
  id: number,
  over: Partial<Bill> & { hasStatement?: boolean; paid?: number; sha?: string[] },
): BillMonthEntry {
  return {
    bill: {
      id,
      payee_id: 1,
      period: "2026-11",
      amount_due_cents: null,
      due_date: null,
      statement_date: null,
      insurance_policy_id: null,
      fields_reviewed: false,
      notes: null,
      created_at: "",
      ...over,
    },
    hasStatement: over.hasStatement ?? over.statement_date !== undefined,
    paidCents: over.paid ?? 0,
    sha256s: over.sha ?? [],
  };
}

/** Each stored file gets its own relative path and hash unless `sha` is fixed. */
function routeFiles(fixedSha?: string) {
  invokeMock.mockImplementation(async (cmd, args) => {
    if (cmd === "bills_archive_file") {
      nextSha += 1;
      const sha = fixedSha ?? String(nextSha).padStart(64, "0");
      return {
        relativePath: `bills/Lumen Satellite/2026/11-2026-statement-${sha.slice(-3)}-${nextSha}.pdf`,
        absolutePath: "/book/x.pdf",
        sha256: sha,
        deduplicated: false,
      };
    }
    if (cmd === "pdf_extract_text") {
      return { page_count: 1, pages: [], has_text_layer: true, sha256: "x" };
    }
    if (cmd === "bills_write_index") return undefined;
    throw new Error(`unexpected command ${cmd} ${JSON.stringify(args)}`);
  });
}

beforeEach(() => {
  invokeMock.mockReset();
  nextSha = 0;
  t = openTestDb();
});
afterEach(() => t.close());

async function store(
  payeeId: number,
  kind: "statement" | "payment",
  over: Partial<Parameters<typeof storeBillDocument>[1]> = {},
) {
  return storeBillDocument(t.repos, {
    payeeId,
    period: "2026-11",
    kind,
    source: "upload",
    file: { path: "/in/f.pdf" },
    ...over,
  });
}

describe("chooseBillForDocument", () => {
  it("statement: same date joins, a bill without a statement joins, otherwise a new bill", () => {
    const withStatement = [entry(1, { statement_date: "2026-11-07" })];
    expect(
      chooseBillForDocument(withStatement, { kind: "statement", statementDate: "2026-11-07" }),
    ).toMatchObject({ billId: 1, reason: "statement-date" });
    expect(
      chooseBillForDocument(withStatement, { kind: "statement", statementDate: "2026-11-19" }),
    ).toEqual({ billId: null, reason: "new" });
    expect(
      chooseBillForDocument([entry(5, { hasStatement: false })], {
        kind: "statement",
        statementDate: "2026-11-19",
      }),
    ).toMatchObject({ billId: 5, reason: "no-statement-yet" });
    expect(chooseBillForDocument([], { kind: "statement" })).toEqual({
      billId: null,
      reason: "new",
    });
  });

  it("statement: an explicit bill with a different statement is not overwritten", () => {
    const e = [entry(1, { statement_date: "2026-11-07" })];
    expect(
      chooseBillForDocument(e, { kind: "statement", statementDate: "2026-11-19", billId: 1 }),
    ).toEqual({ billId: null, reason: "new" });
  });

  it("payment: explicit bill, the only bill, the unpaid amount, else the earliest", () => {
    const two = [
      entry(1, { statement_date: "2026-11-07", amount_due_cents: 4321, paid: 1000 }),
      entry(2, { statement_date: "2026-11-19", amount_due_cents: 2500 }),
    ];
    expect(chooseBillForDocument(two, { kind: "payment", billId: 2 })).toMatchObject({
      billId: 2,
      reason: "explicit",
    });
    expect(chooseBillForDocument([two[1]], { kind: "payment" })).toMatchObject({
      billId: 2,
      reason: "only-bill",
    });
    expect(chooseBillForDocument(two, { kind: "payment", amountCents: 3321 })).toMatchObject({
      billId: 1,
      reason: "amount",
    });
    expect(chooseBillForDocument(two, { kind: "payment", amountCents: 2500 })).toMatchObject({
      billId: 2,
      reason: "amount",
    });
    expect(chooseBillForDocument(two, { kind: "payment", amountCents: 99 })).toMatchObject({
      billId: 1,
      reason: "earliest",
    });
    expect(chooseBillForDocument([], { kind: "payment" })).toEqual({
      billId: null,
      reason: "new",
    });
  });
});

describe("storing statements for one payee and month", () => {
  it("a second statement with a different date makes a second bill and leaves the first alone", async () => {
    routeFiles();
    const payee = await t.repos.payees.insert({ name: "Lumen Satellite" });
    const first = await store(payee.id, "statement", {
      fields: {
        amount_due_cents: 4321,
        due_date: "2026-11-25",
        statement_date: "2026-11-07",
        reviewed: true,
      },
    });
    const second = await store(payee.id, "statement", {
      fields: {
        amount_due_cents: 1234,
        due_date: "2026-12-05",
        statement_date: "2026-11-19",
        reviewed: true,
      },
    });
    expect(second.bill.id).not.toBe(first.bill.id);
    expect(second.addedSecondBill).toBe(true);
    expect(second.monthBillCount).toBe(2);
    const firstAfter = await t.repos.bills.getBill(first.bill.id);
    expect(firstAfter).toMatchObject({
      amount_due_cents: 4321,
      due_date: "2026-11-25",
      statement_date: "2026-11-07",
    });
    expect(await t.repos.bills.getBill(second.bill.id)).toMatchObject({
      amount_due_cents: 1234,
      statement_date: "2026-11-19",
    });
    expect(await t.repos.bills.listDocuments(first.bill.id)).toHaveLength(1);
  });

  it("a statement with the same date joins the existing bill", async () => {
    routeFiles();
    const payee = await t.repos.payees.insert({ name: "Lumen Satellite" });
    const fields = { amount_due_cents: 4321, statement_date: "2026-11-07", reviewed: true };
    const first = await store(payee.id, "statement", { fields });
    const again = await store(payee.id, "statement", { fields });
    expect(again.bill.id).toBe(first.bill.id);
    expect(again.addedSecondBill).toBe(false);
    expect(await t.repos.bills.listBillsForMonth(payee.id, "2026-11")).toHaveLength(1);
  });

  it("an identical file is recorded once, even when the month has two bills", async () => {
    const payee = await t.repos.payees.insert({ name: "Lumen Satellite" });
    routeFiles();
    await store(payee.id, "statement", {
      fields: { statement_date: "2026-11-07", reviewed: true },
    });
    await store(payee.id, "statement", {
      fields: { statement_date: "2026-11-19", reviewed: true },
    });
    routeFiles("f".repeat(64));
    const a = await store(payee.id, "payment", { billId: null });
    const b = await store(payee.id, "payment", { billId: null });
    expect(a.added).toBe(true);
    expect(b.added).toBe(false);
    expect(b.bill.id).toBe(a.bill.id);
    const docs = await t.db.select("SELECT id FROM bill_documents WHERE sha256 = ?", [
      "f".repeat(64),
    ]);
    expect(docs).toHaveLength(1);
  });

  it("a payment goes to the chosen bill, else the bill whose unpaid amount equals it", async () => {
    routeFiles();
    const payee = await t.repos.payees.insert({ name: "Lumen Satellite" });
    const one = await store(payee.id, "statement", {
      fields: { amount_due_cents: 4321, statement_date: "2026-11-07", reviewed: true },
    });
    const two = await store(payee.id, "statement", {
      fields: { amount_due_cents: 1234, statement_date: "2026-11-19", reviewed: true },
    });
    const byAmount = await store(payee.id, "payment", {
      documentFields: { amountCents: 1234, docDate: "2026-11-25" },
    });
    expect(byAmount.bill.id).toBe(two.bill.id);
    const explicit = await store(payee.id, "payment", {
      billId: one.bill.id,
      documentFields: { amountCents: 1234, docDate: "2026-11-26" },
    });
    expect(explicit.bill.id).toBe(one.bill.id);
  });

  it("a payment with no bill in the month creates one", async () => {
    routeFiles();
    const payee = await t.repos.payees.insert({ name: "Lumen Satellite" });
    const r = await store(payee.id, "payment");
    expect(r.addedSecondBill).toBe(false);
    expect(r.monthBillCount).toBe(1);
  });

  it("a rescanned (2) statement becomes its own bill, or joins the bill with its date", async () => {
    routeFiles();
    const payee = await t.repos.payees.insert({ name: "Lumen Satellite" });
    const first = await store(payee.id, "statement", {
      fields: { statement_date: "2026-11-07", reviewed: true },
    });
    const rel = "bills/Lumen Satellite/2026/11-2026-statement (2).pdf";
    const file = { area: "bills", relativePath: rel, sha256: "9".repeat(64), absolutePath: "/x" };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entryArg = file as any;
    await indexLibraryBillFile(t.repos, entryArg, {
      payeeId: payee.id,
      period: "2026-11",
      kind: "statement",
    });
    const bills = await t.repos.bills.listBillsForMonth(payee.id, "2026-11");
    expect(bills).toHaveLength(2);
    expect(bills[0].bill.id).toBe(first.bill.id);
    expect(bills[1].sha256s).toEqual(["9".repeat(64)]);

    const joined = { ...file, relativePath: rel.replace("(2)", "(3)"), sha256: "8".repeat(64) };
    await indexLibraryBillFile(t.repos, joined as never, {
      payeeId: payee.id,
      period: "2026-11",
      kind: "statement",
      statementDate: "2026-11-07",
    });
    const after = await t.repos.bills.listBillsForMonth(payee.id, "2026-11");
    expect(after).toHaveLength(2);
    expect(after[0].sha256s).toContain("8".repeat(64));
  });
});

describe("Ask bill-payment action with several bills", () => {
  it("attaches the payment to the prepared bill and names it", async () => {
    const payee = await t.repos.payees.insert({ name: "Lumen Satellite" });
    const one = await t.repos.bills.createBill(payee.id, "2026-11");
    const two = await t.repos.bills.createBill(payee.id, "2026-11");
    await t.repos.bills.updateFields(one.id, {
      amount_due_cents: 4321,
      statement_date: "2026-11-07",
      reviewed: true,
    });
    await t.repos.bills.updateFields(two.id, {
      amount_due_cents: 1234,
      statement_date: "2026-11-19",
      reviewed: true,
    });
    const accounts = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE type = 'EXPENSE' AND parent_id IS NOT NULL LIMIT 1",
    );
    const bank = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const outcome = await executeBillAction(t.repos, {
      kind: "record_bill_payment",
      payee: { id: payee.id },
      period: "2026-11",
      billId: null,
      amountDueCents: null,
      dueDate: null,
      amountCents: 1234,
      paidDate: "2026-11-25",
      payment: { create: { accountId: bank.id, categoryId: accounts[0]?.id ?? null, memo: null } },
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.billId).toBe(two.id);
      expect(outcome.message).toContain("statement of 2026-11-19");
    }
    expect(await t.repos.bills.listBillsForMonth(payee.id, "2026-11")).toHaveLength(2);
  });
});
