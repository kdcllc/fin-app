import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chooseBillForDocument } from "../../src/core/repositories/bills";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => t.close());

async function seed() {
  const payee = await t.repos.payees.insert({ name: "Tailspin Card" });
  const bill = await t.repos.bills.createBill(payee.id, "2026-11");
  const doc = await t.repos.bills.addDocument(bill.id, {
    kind: "payment",
    archived_path: "bills/Tailspin Card/2026/11-a.pdf",
    sha256: "d".repeat(64),
    original_name: "first.pdf",
    source: "upload",
  });
  const second = await t.repos.bills.addDocument(bill.id, {
    kind: "payment",
    archived_path: "bills/Tailspin Card/2026/11-b.pdf",
    sha256: "e".repeat(64),
    original_name: "second.pdf",
    source: "upload",
  });
  return { payee, bill, doc: doc.document, second: second.document };
}

describe("bills.moveItems", () => {
  // Fails if two payments of one payee and month cannot be separated onto their own bills.
  it("moves a document to a new bill of the same month", async () => {
    const { payee, bill, second } = await seed();
    const other = await t.repos.bills.createBill(payee.id, "2026-11");
    const moved = await t.repos.bills.moveItems(bill.id, other.id, { documentIds: [second.id] });
    expect(moved).toEqual({ links: 0, documents: 1 });
    expect((await t.repos.bills.listDocuments(bill.id)).map((d) => d.original_name)).toEqual([
      "first.pdf",
    ]);
    expect((await t.repos.bills.listDocuments(other.id)).map((d) => d.original_name)).toEqual([
      "second.pdf",
    ]);
  });

  it("refuses a bill of another month", async () => {
    const { payee, bill, second } = await seed();
    const other = await t.repos.bills.createBill(payee.id, "2026-12");
    await expect(
      t.repos.bills.moveItems(bill.id, other.id, { documentIds: [second.id] }),
    ).rejects.toThrow(/same payee and month/);
  });
});

describe("chooseBillForDocument newBill", () => {
  it("starts a new bill for a payment when asked, though the month has one", async () => {
    const { payee } = await seed();
    const entries = await t.repos.bills.listBillsForMonth(payee.id, "2026-11");
    expect(chooseBillForDocument(entries, { kind: "payment" }).billId).not.toBeNull();
    expect(chooseBillForDocument(entries, { kind: "payment", newBill: true })).toEqual({
      billId: null,
      reason: "new",
    });
  });
});

describe("bills.deleteBill", () => {
  it("removes the bill with its documents and page text", async () => {
    const { payee, bill } = await seed();
    const other = await t.repos.bills.createBill(payee.id, "2026-11");
    await t.repos.bills.addDocument(other.id, {
      kind: "statement",
      archived_path: "bills/Tailspin Card/2026/11-s.pdf",
      sha256: "9".repeat(64),
      original_name: "statement.pdf",
      source: "upload",
      pages: [{ page_no: 1, text: "Invented zebra statement text." }],
    });
    const bank = await t.repos.accounts.insert({ name: "Invented Bank", kind: "checking" });
    const paid = await t.repos.payments.insert({
      payee_id: payee.id,
      account_id: bank.id,
      category_id: null,
      date: "2026-11-12",
      amount_cents: 3456,
      memo: null,
      source: "manual",
    });
    await t.repos.bills.linkPayment(other.id, paid.id, 3456, "manual");
    expect(await t.repos.bills.deleteBill(other.id)).toBe(true);
    // The link to the transaction goes with the bill; the transaction itself stays.
    expect(await t.repos.bills.listLinks()).toEqual([]);
    expect(await t.repos.payments.get(paid.id)).not.toBeNull();
    expect(await t.repos.bills.getBill(other.id)).toBeNull();
    expect(await t.repos.bills.searchPages("zebra", 10)).toEqual([]);
    expect(await t.repos.bills.getBill(bill.id)).not.toBeNull();
    expect(await t.repos.bills.deleteBill(other.id)).toBe(false);
  });
});
