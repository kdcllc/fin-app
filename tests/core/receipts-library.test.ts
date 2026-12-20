import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createBusiness,
  createReceiptToolCatalog,
  executeReceiptAction,
  extractReceiptFields,
  receiptCandidates,
  receiptFileName,
  receiptFileTarget,
  receiptFolder,
  coversEveryPage,
  receiptPartName,
  regionText,
  suggestPageRegions,
  receiptRangesFromStarts,
  receiptRangeText,
  setBusinessAccounts,
  suggestReceiptStarts,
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

describe("multi-receipt scans", () => {
  const page = (page_no: number, ...lines: string[]) => ({ page_no, text: lines.join("\n") });

  it("starts a receipt on every page unless a page continues one that has no total yet", () => {
    const pages = [
      page(1, "BLUE HERON CAFE", "04/02/2026", "Latte 4.50", "TOTAL 12.50"),
      page(2, "NORTHWIND SUPPLY", "04/03/2026", "Paper 30.00", "Subtotal 30.00"),
      page(3, "Ink 15.25", "TOTAL 45.25"),
      page(4, "Thank you"),
      page(6, "LITWARE GARAGE", "Jan 5, 2026", "Amount paid", "$80.00"),
    ];
    // Page 4 follows a finished receipt; page 5 was not read; page 6 has its own date.
    expect(suggestReceiptStarts(6, pages)).toEqual([1, 2, 4, 5, 6]);
    expect(suggestReceiptStarts(3, [])).toEqual([1, 2, 3]);
    expect(suggestReceiptStarts(0, [])).toEqual([]);
  });

  it("a page with its own date starts a new receipt even when the last one had no total", () => {
    expect(
      suggestReceiptStarts(2, [
        page(1, "CONTOSO PARKING", "2026-05-01", "Paid 6.00"),
        page(2, "CONTOSO PARKING", "2026-05-02", "Paid 6.00"),
      ]),
    ).toEqual([1, 2]);
  });

  it("turns start pages into ranges covering every page once", () => {
    expect(receiptRangesFromStarts(5, [4, 2, 2, 9, 0])).toEqual([
      { first: 1, last: 1 },
      { first: 2, last: 3 },
      { first: 4, last: 5 },
    ]);
    expect(receiptRangesFromStarts(3, [])).toEqual([{ first: 1, last: 3 }]);
    expect(receiptRangesFromStarts(0, [1])).toEqual([]);
  });

  it("joins a range's page text in order and names the part", () => {
    const pages = [page(3, "c"), page(1, "a"), page(2, "b")];
    expect(receiptRangeText(pages, { first: 2, last: 3 })).toBe("b\n\nc");
    expect(receiptPartName("scan.pdf", { first: 2, last: 2 })).toBe("scan.pdf (page 2)");
    expect(receiptPartName("scan.pdf", { first: 2, last: 4 })).toBe("scan.pdf (pages 2-4)");
  });
});

describe("several receipts on one page", () => {
  /** A 600x800 pt page; each line is [x, y, text] with 10 pt text. */
  const laidOut = (page_no: number, lines: [number, number, string][]) => ({
    page_no,
    text: lines.map((l) => l[2]).join("\n"),
    width: 600,
    height: 800,
    runs: lines.map(([x, y, text]) => ({
      text,
      x,
      y,
      width: text.length * 5,
      height: 10,
      font_size: 10,
    })),
  });
  const receiptAt = (x: number, y: number, name: string, date: string, total: string) =>
    [
      [x, y, name],
      [x, y + 15, date],
      [x, y + 30, "Item one 3.00"],
      [x, y + 45, `TOTAL ${total}`],
    ] as [number, number, string][];

  it("finds receipts laid side by side and reads each one's own text", () => {
    const page = laidOut(1, [
      ...receiptAt(20, 40, "BLUE HERON CAFE", "2026-04-02", "12.50"),
      ...receiptAt(330, 60, "NORTHWIND SUPPLY", "2026-04-03", "45.25"),
    ]);
    const regions = suggestPageRegions(page);
    expect(regions).toHaveLength(2);
    expect(regions[0].x + regions[0].width).toBeLessThan(330 / 600);
    expect(regions[1].x).toBeGreaterThan(200 / 600);
    expect(extractReceiptFields(regionText(page, regions[0]))).toEqual({
      merchant: "BLUE HERON CAFE",
      date: "2026-04-02",
      totalCents: 1250,
    });
    expect(extractReceiptFields(regionText(page, regions[1]))).toEqual({
      merchant: "NORTHWIND SUPPLY",
      date: "2026-04-03",
      totalCents: 4525,
    });
  });

  it("finds stacked receipts, and keeps a stray logo with the receipt under it", () => {
    const page = laidOut(1, [
      [20, 20, "*"],
      ...receiptAt(20, 80, "BLUE HERON CAFE", "2026-04-02", "12.50"),
      ...receiptAt(20, 500, "LITWARE GARAGE", "2026-04-05", "80.00"),
    ]);
    const regions = suggestPageRegions(page);
    expect(regions).toHaveLength(2);
    expect(regions[0].y).toBeLessThanOrEqual(20 / 800);
    expect(regionText(page, regions[1])).toContain("LITWARE GARAGE");
    expect(regionText(page, regions[0])).not.toContain("LITWARE");
  });

  it("keeps one receipt with a blank band in the middle whole", () => {
    const page = laidOut(1, [
      [20, 40, "CONTOSO PARKING"],
      [20, 55, "2026-05-01"],
      [20, 70, "Entry 08:10"],
      [20, 400, "Exit 17:45"],
      [20, 415, "Rate daily"],
      [20, 430, "TOTAL 18.00"],
    ]);
    expect(suggestPageRegions(page)).toEqual([]);
    expect(suggestPageRegions({ page_no: 1, text: "x", runs: page.runs })).toEqual([]);
    expect(suggestPageRegions({ page_no: 1, text: "" })).toEqual([]);
  });

  it("makes one receipt per area and starts a new receipt after an area page", () => {
    const left = { x: 0, y: 0, width: 0.5, height: 1 };
    const right = { x: 0.5, y: 0, width: 0.5, height: 1 };
    const ranges = receiptRangesFromStarts(4, [], { 2: [left, right], 9: [left] });
    expect(ranges).toEqual([
      { first: 1, last: 1 },
      { first: 2, last: 2, region: left },
      { first: 2, last: 2, region: right },
      { first: 3, last: 4 },
    ]);
    expect(coversEveryPage(4, ranges)).toBe(true);
    expect(receiptPartName("scan.pdf", ranges[2], 2)).toBe("scan.pdf (page 2, receipt 2)");
  });

  it("checks that receipts cover every page once", () => {
    const area = { x: 0, y: 0, width: 0.5, height: 0.5 };
    expect(coversEveryPage(2, [{ first: 1, last: 2 }])).toBe(true);
    expect(coversEveryPage(1, [{ first: 1, last: 1, region: area }])).toBe(true);
    expect(
      coversEveryPage(2, [
        { first: 1, last: 1, region: area },
        { first: 1, last: 1 },
        { first: 2, last: 2 },
      ]),
    ).toBe(false);
    expect(coversEveryPage(2, [{ first: 1, last: 2, region: area }])).toBe(false);
    expect(
      coversEveryPage(1, [{ first: 1, last: 1, region: { ...area, width: 0.9, x: 0.5 } }]),
    ).toBe(false);
    expect(coversEveryPage(1, [{ first: 1, last: 1, region: { ...area, width: 0.001 } }])).toBe(
      false,
    );
    expect(coversEveryPage(2, [{ first: 1, last: 1 }])).toBe(false);
    expect(coversEveryPage(1, [])).toBe(false);
  });
});

describe("receiptFileTarget", () => {
  const row = {
    archived_path: "receipts/Personal/Undated/undated receipt.JPG",
    business_name: null,
    receipt_date: null,
    payee_name: null,
    merchant: null,
  };

  it("names the file by date and payee, else merchant, in its business and year folder", () => {
    expect(
      receiptFileTarget({
        ...row,
        business_name: "Tailwind Studio",
        receipt_date: "2026-04-02",
        payee_name: "Blue Heron Cafe",
        merchant: "BLUE HERON CAFE #12",
      }),
    ).toEqual({
      folder: ["Tailwind Studio", "2026"],
      targetName: "2026-04-02 Blue Heron Cafe.jpg",
    });
    expect(
      receiptFileTarget({ ...row, receipt_date: "2025-12-30", merchant: "Corner Pharmacy" }),
    ).toEqual({ folder: ["Personal", "2025"], targetName: "2025-12-30 Corner Pharmacy.jpg" });
    expect(receiptFileTarget({ ...row, merchant: "  " })).toEqual({
      folder: ["Personal", "Undated"],
      targetName: "undated receipt.jpg",
    });
  });
});

describe("receipts.setArchivedPath", () => {
  it("records a new path inside the receipts folder only", async () => {
    const { receipt } = await t.repos.receipts.insert(file());
    const moved = await t.repos.receipts.setArchivedPath(
      receipt.id,
      "receipts/Personal/2026/2026-04-02 Cafe.pdf",
    );
    expect(moved?.archived_path).toBe("receipts/Personal/2026/2026-04-02 Cafe.pdf");
    for (const bad of ["bills/x.pdf", "receipts/../bills/x.pdf", "receipts\\x.pdf", "/x.pdf"]) {
      await expect(t.repos.receipts.setArchivedPath(receipt.id, bad)).rejects.toThrow(/receipts/);
    }
    expect(await t.repos.receipts.setArchivedPath(999_999, "receipts/a.pdf")).toBeNull();
  });
});
