import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import {
  BillLibraryError,
  MAX_OCR_PAGES,
  findUnindexedLibraryFiles,
  indexLibraryBillFile,
  indexLibraryInsuranceFile,
  readDocumentPages,
  rewriteIndexes,
  scanBackfillSource,
  storeBillDocument,
  storeInsuranceDocument,
} from "../src/bill-library";
import { openTestDb, type TestDb } from "./support/test-db";

const SHA = "a".repeat(64);

function run(text: string) {
  return { text, x: 0, y: 0, width: 10, height: 10, font_size: 10 };
}
function page(index: number, text: string) {
  return { index, width: 100, height: 100, runs: text === "" ? [] : [run(text)] };
}
function pdfDoc(texts: string[]) {
  return {
    page_count: texts.length,
    pages: texts.map((t, i) => page(i, t)),
    has_text_layer: true,
    sha256: SHA,
  };
}
function archived(rel: string) {
  return { relativePath: rel, absolutePath: `/book/${rel}`, sha256: SHA, deduplicated: false };
}

/** Route mocked commands; unknown commands fail loudly. */
function route(handlers: Record<string, (args?: Record<string, unknown>) => unknown>) {
  invokeMock.mockImplementation(async (cmd, args) => {
    const h = handlers[cmd];
    if (h === undefined) throw new Error(`unexpected command ${cmd}`);
    return h(args);
  });
}

beforeEach(() => {
  invokeMock.mockReset();
});

describe("readDocumentPages", () => {
  it("returns no pages for a non-PDF", async () => {
    expect(await readDocumentPages("/x/a.csv")).toEqual({
      pages: [],
      pageCount: null,
      pagesUnread: 0,
    });
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("OCRs only empty pages, caps at 40 and reports the rest as unread", async () => {
    const texts = ["text page", ...Array.from({ length: 44 }, () => "")];
    const ocrPages: number[] = [];
    route({
      pdf_extract_text: () => pdfDoc(texts),
      ocr_pdf_page: (a) => {
        ocrPages.push(a?.pageIndex as number);
        return page(a?.pageIndex as number, a?.pageIndex === 2 ? "" : "ocr text");
      },
    });
    const r = await readDocumentPages("/x/a.PDF");
    expect(r.pageCount).toBe(45);
    expect(ocrPages).toHaveLength(MAX_OCR_PAGES);
    expect(ocrPages[0]).toBe(1);
    expect(r.pages[0]).toEqual({ page_no: 1, text: "text page" });
    // 44 empty: 40 OCR'd (1 of them empty) + 4 past the cap
    expect(r.pagesUnread).toBe(5);
    expect(r.pages).toHaveLength(1 + 39);
  });

  it("counts pages as unread when OCR is unavailable, without an error", async () => {
    route({
      pdf_extract_text: () => pdfDoc(["", "has text", ""]),
      ocr_pdf_page: () => {
        throw new Error("OCR models are not installed");
      },
    });
    const r = await readDocumentPages("/x/a.pdf");
    expect(r).toEqual({ pages: [{ page_no: 2, text: "has text" }], pageCount: 3, pagesUnread: 2 });
    expect(invokeMock.mock.calls.filter((c) => c[0] === "ocr_pdf_page")).toHaveLength(1);
  });
});

describe("storeBillDocument", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  it("archives, reads pages, records in one transaction, then writes the index (in order)", async () => {
    const payee = await t.repos.payees.insert({ name: "Northwind Power" });
    const order: string[] = [];
    route({
      bills_archive_file: (a) => {
        order.push("archive");
        expect(a?.request).toEqual({
          source: { path: "/in/scan.pdf" },
          area: "bills",
          folder: ["Northwind Power", "2026"],
          targetName: "03-2026-statement.pdf",
        });
        return archived("bills/Northwind Power/2026/03-2026-statement.pdf");
      },
      pdf_extract_text: () => {
        order.push("pages");
        return pdfDoc(["Total due 12.00"]);
      },
      bills_write_index: (a) => {
        order.push("index");
        expect(a?.area).toBe("bills");
        expect(String(a?.csvText)).toContain("Northwind Power");
      },
    });
    const txSpy = vi.spyOn(t.repos, "withTransaction");
    const r = await storeBillDocument(t.repos, {
      payeeId: payee.id,
      period: "2026-03",
      kind: "statement",
      source: "upload",
      file: { path: "/in/scan.pdf" },
      fields: { amount_due_cents: 1200, reviewed: false },
    });
    expect(order).toEqual(["archive", "pages", "index"]);
    expect(txSpy).toHaveBeenCalledTimes(1);
    expect(r.warning).toBeUndefined();
    expect(r.bill.amount_due_cents).toBe(1200);
    expect(r.document.page_count).toBe(1);
    expect(r.document.original_name).toBe("scan.pdf");
    expect(await t.repos.bills.listPages("bill", r.document.id)).toHaveLength(1);
  });

  it("records nothing when the archive fails", async () => {
    const payee = await t.repos.payees.insert({ name: "Northwind Power" });
    route({
      bills_archive_file: () => {
        throw new Error("cannot read source file");
      },
    });
    const err = await storeBillDocument(t.repos, {
      payeeId: payee.id,
      period: "2026-03",
      kind: "statement",
      source: "upload",
      file: { path: "/in/scan.pdf" },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BillLibraryError);
    expect((err as BillLibraryError).stage).toBe("archive");
    expect(await t.db.select("SELECT id FROM bills")).toHaveLength(0);
    expect(invokeMock.mock.calls.map((c) => c[0])).toEqual(["bills_archive_file"]);
  });

  it("returns a warning and keeps the bill when the index write fails", async () => {
    const payee = await t.repos.payees.insert({ name: "Northwind Power" });
    route({
      bills_archive_file: () => archived("bills/Northwind Power/2026/03-2026-payment.csv"),
      bills_write_index: () => {
        throw new Error("disk full");
      },
    });
    const r = await storeBillDocument(t.repos, {
      payeeId: payee.id,
      period: "2026-03",
      kind: "payment",
      source: "upload",
      file: { base64: "aGk=", name: "pay.csv" },
    });
    expect(r.warning).toContain("disk full");
    expect(await t.db.select("SELECT id FROM bill_documents")).toHaveLength(1);
  });

  it("records text-not-read (pages_unread > 0, page_count null) when PDF extraction fails", async () => {
    const payee = await t.repos.payees.insert({ name: "Northwind Power" });
    route({
      bills_archive_file: () => archived("bills/Northwind Power/2026/03-2026-statement.pdf"),
      pdf_extract_text: () => {
        throw new Error("corrupt pdf");
      },
      bills_write_index: () => undefined,
    });
    const r = await storeBillDocument(t.repos, {
      payeeId: payee.id,
      period: "2026-03",
      kind: "statement",
      source: "upload",
      file: { path: "/in/scan.pdf" },
    });
    expect(r.warning).toContain("corrupt pdf");
    const rows = await t.db.select<{ pages_unread: number; page_count: number | null }>(
      "SELECT pages_unread, page_count FROM bill_documents",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].pages_unread).toBeGreaterThan(0);
    expect(rows[0].page_count).toBeNull();
    expect(r.document.pages_unread).toBeGreaterThan(0);
    expect(r.document.page_count).toBeNull();
  });

  it("says the file was copied when recording fails and rolls the bill back", async () => {
    const payee = await t.repos.payees.insert({ name: "Northwind Power" });
    route({
      bills_archive_file: () => archived("bills/Northwind Power/2026/03-2026-statement.csv"),
    });
    const err = await storeBillDocument(t.repos, {
      payeeId: payee.id,
      period: "2026-03",
      kind: "statement",
      source: "upload",
      file: { path: "/in/s.csv" },
      fields: { amount_due_cents: 1.5, reviewed: false },
    }).catch((e: unknown) => e);
    expect((err as BillLibraryError).stage).toBe("record");
    expect((err as Error).message).toContain("was copied to bills/Northwind Power/2026");
    expect(await t.db.select("SELECT id FROM bills")).toHaveLength(0);
    expect(invokeMock.mock.calls.map((c) => c[0])).not.toContain("bills_write_index");
  });
});

describe("storeInsuranceDocument", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  it("archives under the insurance folder and rewrites insurance/index.csv", async () => {
    const policy = await t.repos.insurance.createPolicy({
      insurer: "Acme Mutual",
      label: "Home",
      term_start: "2026-01-01",
      term_end: "2026-12-31",
    });
    route({
      bills_archive_file: (a) => {
        expect(a?.request).toMatchObject({
          area: "insurance",
          folder: ["Acme Mutual", "Home 2026-2026"],
          targetName: "declarations.pdf",
        });
        return archived("insurance/Acme Mutual/Home 2026-2026/declarations.pdf");
      },
      pdf_extract_text: () => pdfDoc(["Policy text", ""]),
      ocr_pdf_page: () => page(1, ""),
      bills_write_index: (a) => expect(a?.area).toBe("insurance"),
    });
    const r = await storeInsuranceDocument(t.repos, {
      policyId: policy.id,
      kind: "declarations",
      source: "upload",
      file: { path: "/in/decl.pdf" },
    });
    expect(r.document.page_count).toBe(2);
    expect(r.document.pages_unread).toBe(1);
    expect(r.warning).toBeUndefined();
  });
});

describe("document fields and in-place indexing", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  it("storeBillDocument saves documentFields on the document row", async () => {
    const payee = await t.repos.payees.insert({ name: "Northwind Power" });
    route({
      bills_archive_file: () => archived("bills/Northwind Power/2026/03-2026-payment.pdf"),
      pdf_extract_text: () => pdfDoc(["Paid 45.67"]),
      bills_write_index: () => undefined,
    });
    const r = await storeBillDocument(t.repos, {
      payeeId: payee.id,
      period: "2026-03",
      kind: "payment",
      source: "upload",
      file: { path: "/in/paid.pdf" },
      documentFields: { amountCents: 4567, docDate: "2026-03-12" },
    });
    expect(r.document.amount_cents).toBe(4567);
    expect(r.document.doc_date).toBe("2026-03-12");
  });

  it("indexLibraryBillFile reads pages from the absolute path and records in place", async () => {
    const payee = await t.repos.payees.insert({ name: "Northwind Power" });
    const entry = {
      area: "bills" as const,
      relativePath: "bills/Northwind Power/2026/03-2026-statement.pdf",
      sha256: SHA,
      absolutePath: "/book/bills/Northwind Power/2026/03-2026-statement.pdf",
    };
    let readPath: unknown;
    route({
      pdf_extract_text: (a) => {
        readPath = a?.path;
        return pdfDoc(["Total due 12.00", "Second page"]);
      },
      bills_write_index: (a) => expect(a?.area).toBe("bills"),
    });
    const r = await indexLibraryBillFile(t.repos, entry, {
      payeeId: payee.id,
      period: "2026-03",
      kind: "statement",
    });
    expect(readPath).toBe(entry.absolutePath);
    expect(r.added).toBe(true);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "bills_archive_file")).toBe(false);
    const [doc] = await t.db.select<{
      source: string;
      sha256: string;
      archived_path: string;
      page_count: number | null;
    }>("SELECT source, sha256, archived_path, page_count FROM bill_documents");
    expect(doc).toEqual({
      source: "sync",
      sha256: SHA,
      archived_path: entry.relativePath,
      page_count: 2,
    });
    const id = (await t.db.select<{ id: number }>("SELECT id FROM bill_documents"))[0].id;
    expect(await t.repos.bills.listPages("bill", id)).toHaveLength(2);
  });

  it("indexLibraryBillFile still records the file as Text not read when reading fails", async () => {
    const payee = await t.repos.payees.insert({ name: "Northwind Power" });
    route({
      pdf_extract_text: () => {
        throw new Error("corrupt pdf");
      },
      bills_write_index: () => undefined,
    });
    const r = await indexLibraryBillFile(
      t.repos,
      {
        area: "bills",
        relativePath: "bills/Northwind Power/2026/03-2026-statement.pdf",
        sha256: SHA,
        absolutePath: "/book/bills/Northwind Power/2026/03-2026-statement.pdf",
      },
      { payeeId: payee.id, period: "2026-03", kind: "statement" },
    );
    expect(r.warning).toContain("corrupt pdf");
    const rows = await t.db.select<{ pages_unread: number; page_count: number | null }>(
      "SELECT pages_unread, page_count FROM bill_documents",
    );
    expect(rows).toEqual([{ pages_unread: 1, page_count: null }]);
  });

  it("indexLibraryInsuranceFile stores pages in place and a read failure still records the file", async () => {
    const policy = await t.repos.insurance.createPolicy({
      insurer: "Acme Mutual",
      label: "Home",
      term_start: "2026-01-01",
      term_end: "2026-12-31",
    });
    route({
      pdf_extract_text: (a) => {
        if (String(a?.path).endsWith("bad.pdf")) throw new Error("corrupt pdf");
        return pdfDoc(["Policy text"]);
      },
      bills_write_index: (a) => expect(a?.area).toBe("insurance"),
    });
    const base = { area: "insurance" as const, sha256: SHA };
    await indexLibraryInsuranceFile(
      t.repos,
      {
        ...base,
        relativePath: "insurance/Acme Mutual/Home/policy.pdf",
        absolutePath: "/book/insurance/Acme Mutual/Home/policy.pdf",
      },
      { policyId: policy.id, kind: "policy" },
    );
    const r = await indexLibraryInsuranceFile(
      t.repos,
      {
        ...base,
        sha256: "b".repeat(64),
        relativePath: "insurance/Acme Mutual/Home/bad.pdf",
        absolutePath: "/book/insurance/Acme Mutual/Home/bad.pdf",
      },
      { policyId: policy.id, kind: "other" },
    );
    expect(r.warning).toContain("corrupt pdf");
    const rows = await t.db.select<{
      source: string;
      page_count: number | null;
      pages_unread: number;
    }>("SELECT source, page_count, pages_unread FROM insurance_documents ORDER BY id");
    expect(rows).toEqual([
      { source: "sync", page_count: 1, pages_unread: 0 },
      { source: "sync", page_count: null, pages_unread: 1 },
    ]);
  });
});

describe("scans", () => {
  it("scanBackfillSource accounts for every entry", async () => {
    const entry = (segs: string[], reason?: string) => ({
      relativeSegments: segs,
      absolutePath: `/src/${segs.join("/")}`,
      size: 3,
      ...(reason === undefined ? {} : { skippedReason: reason }),
    });
    const entries = [
      entry(["Pine", "2026", "03-2026-statement.pdf"]),
      entry(["Pine", "2026", "notes.pdf"]),
      entry(["Pine", "2026", "Thumbs.db"], "system"),
      entry(["link.pdf"], "symlink"),
      entry(["a", "b", "c", "d", "e", "f", "g.pdf"], "too_deep"),
    ];
    route({ bills_scan_source: () => entries });
    const r = await scanBackfillSource("/src");
    expect(r.recognised).toHaveLength(1);
    expect(r.unrecognised).toHaveLength(1);
    expect(r.skipped).toHaveLength(3);
    expect(r.recognised.length + r.unrecognised.length + r.skipped.length).toBe(entries.length);
    expect(r.recognised[0].classification.kind).toBe("statement");
    expect(invokeMock).toHaveBeenCalledWith("bills_scan_source", { root: "/src" });
  });

  it("findUnindexedLibraryFiles returns library files no document points at", async () => {
    const t = openTestDb();
    try {
      const payee = await t.repos.payees.insert({ name: "Pine" });
      const bill = await t.repos.bills.upsertBill(payee.id, "2026-03");
      await t.repos.bills.addDocument(bill.id, {
        kind: "statement",
        archived_path: "bills/Pine/2026/03-2026-statement.pdf",
        sha256: SHA,
        original_name: "a.pdf",
        source: "upload",
      });
      route({
        bills_scan_library: () => [
          { area: "bills", relativePath: "bills/Pine/2026/03-2026-statement.pdf", sha256: SHA },
          { area: "bills", relativePath: "bills/Pine/2026/04-2026-payment.pdf", sha256: SHA },
          { area: "bills", relativePath: "bills/Pine/2026/misc.pdf", sha256: SHA },
          { area: "insurance", relativePath: "insurance/Acme/Home/policy.pdf", sha256: SHA },
        ],
      });
      const r = await findUnindexedLibraryFiles(t.repos);
      expect(r.map((f) => f.relativePath)).toEqual([
        "bills/Pine/2026/04-2026-payment.pdf",
        "bills/Pine/2026/misc.pdf",
        "insurance/Acme/Home/policy.pdf",
      ]);
      expect(r[0].classification).toMatchObject({
        status: "recognised",
        kind: "payment",
        month: 4,
      });
      expect(r[1].classification).toMatchObject({ status: "unrecognised" });
      expect(r[2].classification).toBeNull();
    } finally {
      t.close();
    }
  });

  it("rewriteIndexes writes both areas", async () => {
    const t = openTestDb();
    try {
      const areas: string[] = [];
      route({ bills_write_index: (a) => void areas.push(String(a?.area)) });
      await rewriteIndexes(t.repos);
      expect(areas).toEqual(["bills", "insurance"]);
    } finally {
      t.close();
    }
  });
});
