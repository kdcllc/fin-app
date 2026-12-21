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
