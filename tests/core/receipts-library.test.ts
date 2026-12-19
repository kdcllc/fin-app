import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createBusiness,
  createReceiptToolCatalog,
  executeReceiptAction,
  extractReceiptFields,
  receiptCandidates,
  receiptFileName,
  receiptFolder,
  setBusinessAccounts,
  type AgentToolContext,
  type NewReceipt,
  type PreparedReceiptAction,
} from "../../src/core";
import { missingReceipts } from "../../src/modules/business/receipts/missing";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => t.close());

let fileNo = 0;
function file(extra: Partial<NewReceipt> = {}): NewReceipt {
  fileNo += 1;
  return {
    business_id: null,
    archived_path: `receipts/Personal/2026/receipt-${fileNo}.pdf`,
    sha256: String(fileNo).padStart(64, "0"),
    original_name: `scan-${fileNo}.pdf`,
    ...extra,
  };
}

async function spend(accountId: number, payeeId: number, date: string, cents: number) {
  return t.repos.payments.insert({
    payee_id: payeeId,
    account_id: accountId,
    category_id: null,
    date,
    amount_cents: cents,
    memo: null,
    source: "manual",
  });
}

describe("receipts repository", () => {
  it("stores a file once, filters, updates, links and deletes", async () => {
    const biz = await createBusiness(t.repos, { name: "Tailwind Studio" });
    const a = await t.repos.receipts.insert(
      file({
        business_id: biz.id,
        merchant: "Contoso Office",
        receipt_date: "2026-04-02",
        total_cents: 1999,
        text: "paper toner",
      }),
    );
    expect(a.added).toBe(true);
    const again = await t.repos.receipts.insert({ ...file(), sha256: a.receipt.sha256 });
    expect(again).toMatchObject({ added: false, receipt: { id: a.receipt.id } });
    await t.repos.receipts.insert(
      file({ merchant: "Corner Pharmacy", receipt_date: "2025-12-30" }),
    );

    expect((await t.repos.receipts.list({ businessId: biz.id })).map((r) => r.merchant)).toEqual([
      "Contoso Office",
    ]);
    expect((await t.repos.receipts.list({ businessId: null })).map((r) => r.merchant)).toEqual([
      "Corner Pharmacy",
    ]);
    expect(await t.repos.receipts.list({ year: 2025 })).toHaveLength(1);
    expect((await t.repos.receipts.list({ search: "TONER" }))[0].business_name).toBe(
      "Tailwind Studio",
    );

    await expect(t.repos.receipts.update(a.receipt.id, { total_cents: -1 })).rejects.toThrow(
      /zero or more/,
    );
    expect((await t.repos.receipts.update(a.receipt.id, { notes: "Client workshop" }))?.notes).toBe(
      "Client workshop",
    );

    const card = await t.repos.accounts.insert({ name: "Work Card", kind: "credit" });
    const shop = await t.repos.payees.insert({ name: "Contoso Office" });
    const tx = await spend(card.id, shop.id, "2026-04-02", 1999);
    await expect(t.repos.receipts.setTransaction(a.receipt.id, 999_999)).rejects.toThrow(
      /does not exist/,
    );
    expect((await t.repos.receipts.setTransaction(a.receipt.id, tx.id))?.transaction_date).toBe(
      "2026-04-02",
    );
    expect(await t.repos.receipts.linkedTransactionIds()).toEqual(new Set([tx.id]));
    expect(await t.repos.receipts.list({ linked: false })).toHaveLength(1);

    expect(await t.repos.receipts.delete(a.receipt.id)).toBe(true);
    expect(await t.repos.receipts.get(a.receipt.id)).toBeNull();
  });
});

describe("extractReceiptFields", () => {
  it("reads merchant, date and the labelled total, not the subtotal", () => {
    const text = [
      "FABRIKAM HARDWARE",
      "123 Sample Ave",
      "03/14/2026 10:42",
      "Wood screws        6.49",
      "Drill bit set     21.00",
      "Subtotal          27.49",
      "Tax                2.27",
      "TOTAL             29.76",
      "VISA ****         29.76",
    ].join("\n");
    expect(extractReceiptFields(text)).toEqual({
      merchant: "FABRIKAM HARDWARE",
      date: "2026-03-14",
      totalCents: 2976,
    });
  });

  it("handles a total on the next line, month names, thousands, and empty text", () => {
    expect(
      extractReceiptFields("Thank you!\nLitware Rentals\nJan 5, 2026\nAmount paid\n$1,250.00"),
    ).toEqual({ merchant: "Litware Rentals", date: "2026-01-05", totalCents: 125_000 });
    expect(extractReceiptFields("")).toEqual({ merchant: null, date: null, totalCents: null });
  });
});

describe("receipt naming", () => {
  it("files receipts by business (or Personal) and year", () => {
    expect(receiptFolder("Tailwind Studio", "2026-03-14")).toEqual(["Tailwind Studio", "2026"]);
    expect(receiptFolder(null, null)).toEqual(["Personal", "Undated"]);
    expect(receiptFileName("2026-03-14", "Fabrikam: Hardware/Tools", "JPG")).toBe(
      "2026-03-14 Fabrikam_ Hardware_Tools.jpg",
    );
    expect(receiptFileName(null, null, "pdf")).toBe("undated receipt.pdf");
  });
});

describe("receiptCandidates and missingReceipts", () => {
  it("suggests same-total transactions near the date, payee first, and lists business expenses without a receipt", async () => {
    const biz = await createBusiness(t.repos, { name: "Tailwind Studio" });
    const card = await t.repos.accounts.insert({ name: "Work Card", kind: "credit" });
    await setBusinessAccounts(t.repos, biz.id, [card.id]);
    const shop = await t.repos.payees.insert({ name: "Fabrikam Hardware" });
    const other = await t.repos.payees.insert({ name: "Wingtip Toys" });
    const near = await spend(card.id, other.id, "2026-03-14", 2976);
    const named = await spend(card.id, shop.id, "2026-03-16", 2976);
    await spend(card.id, shop.id, "2026-03-30", 2976); // too far
    const big = await spend(card.id, other.id, "2026-05-01", 18_000);

    const { receipt } = await t.repos.receipts.insert(
      file({
        business_id: biz.id,
        payee_id: shop.id,
        receipt_date: "2026-03-14",
        total_cents: 2976,
      }),
    );
    const found = await receiptCandidates(t.repos, receipt);
    expect(found.map((c) => c.transaction_id)).toEqual([named.id, near.id]);

    await t.repos.receipts.setTransaction(receipt.id, named.id);
    const missing = await missingReceipts(t.repos, biz.id, 2026);
    expect(missing.map((m) => m.transaction_id)).not.toContain(named.id);
    expect(missing.map((m) => m.transaction_id)).toContain(near.id);
    const over = await missingReceipts(t.repos, biz.id, 2026, 7_500);
    expect(over.map((m) => [m.transaction_id, m.amount_cents])).toEqual([[big.id, 18_000]]);
  });
});

describe("Ask and stored receipts", () => {
  it("receipts_list shows stored receipts, and recording with receipt_id links the receipt", async () => {
    const card = await t.repos.accounts.insert({ name: "Work Card", kind: "credit" });
    await t.repos.categories.insert({ name: "Supplies" });
    await t.repos.payees.insert({
      name: "Fabrikam Hardware",
      default_account_id: card.id,
    });
    const { receipt } = await t.repos.receipts.insert(
      file({
        merchant: "Fabrikam Hardware",
        receipt_date: "2026-03-14",
        total_cents: 2976,
        text: "TOTAL 29.76",
      }),
    );
    const ctx: AgentToolContext = { repos: t.repos, today: "2026-03-20", sqlTool: null };
    const tools = createReceiptToolCatalog();
    const list = await tools.find((x) => x.spec.name === "receipts_list")!.run({}, ctx);
    expect(list.ok).toBe(true);
    if (list.ok) {
      expect((list.data as { receipts: { id: number; linked: boolean }[] }).receipts).toEqual([
        expect.objectContaining({ id: receipt.id, linked: false, total: "$29.76" }),
      ]);
    }

    const prep = tools.find((x) => x.spec.name === "receipts_prepare_record")!;
    const r = await prep.run(
      {
        payee: "Fabrikam Hardware",
        date: "2026-03-14",
        total: 29.76,
        category: "Supplies",
        receipt_id: receipt.id,
      },
      ctx,
    );
    if (!r.ok) throw new Error(r.error.message);
    const prepared = r.data as unknown as PreparedReceiptAction;
    expect(prepared.action.receiptId).toBe(receipt.id);
    const out = await executeReceiptAction(t.repos, prepared.action);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect((await t.repos.receipts.get(receipt.id))?.transaction_id).toBe(out.transactionId);

    const again = await prep.run(
      { payee: "Fabrikam Hardware", date: "2026-03-14", total: 29.76, receipt_id: receipt.id },
      ctx,
    );
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error.code).toBe("already_recorded");
  });
});
