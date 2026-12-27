/**
 * Generated invoice/estimate documents: the schema v2 backfill, which versions are deletable,
 * the delete order (file first, row after) and the emailed marks. All values are invented;
 * databases are in memory and the file remover is a stub.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deleteEstimateDocument,
  deleteInvoiceDocument,
  DocumentDeleteError,
  documentDeletable,
  markDocumentsEmailed,
  type DocumentFileIo,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
afterEach(() => t?.close());

const ARCHIVE = "/books/sample/invoices/";

async function seed(): Promise<{ biz: number; cust: number }> {
  const biz = (await t.db.execute("INSERT INTO businesses (name) VALUES ('Sample Studio')"))
    .lastInsertId;
  const cust = (
    await t.db.execute("INSERT INTO customers (business_id, name) VALUES (?, 'Sample Client')", [
      biz,
    ])
  ).lastInsertId;
  return { biz, cust };
}

async function invoice(
  s: { biz: number; cust: number },
  status: string,
  sentAt: string | null,
): Promise<number> {
  return (
    await t.db.execute(
      "INSERT INTO invoices (business_id, customer_id, status, sent_at) VALUES (?, ?, ?, ?)",
      [s.biz, s.cust, status, sentAt],
    )
  ).lastInsertId;
}

async function estimate(
  s: { biz: number; cust: number },
  status: string,
  sentAt: string | null,
): Promise<number> {
  return (
    await t.db.execute(
      "INSERT INTO estimates (business_id, customer_id, status, sent_at) VALUES (?, ?, ?, ?)",
      [s.biz, s.cust, status, sentAt],
    )
  ).lastInsertId;
}

async function invDoc(
  invoiceId: number,
  kind: string,
  path: string,
  sha: string,
  emailedAt: string | null = null,
): Promise<number> {
  const withCol = (await t.db.select("PRAGMA table_info(invoice_documents)")).some(
    (c) => (c as { name: string }).name === "emailed_at",
  );
  const sql = withCol
    ? `INSERT INTO invoice_documents (invoice_id, kind, archived_path, sha256, created_at, emailed_at)
       VALUES (?, ?, ?, ?, '2026-01-02 03:04:05', ?)`
    : `INSERT INTO invoice_documents (invoice_id, kind, archived_path, sha256, created_at)
       VALUES (?, ?, ?, ?, '2026-01-02 03:04:05')`;
  const params = withCol ? [invoiceId, kind, path, sha, emailedAt] : [invoiceId, kind, path, sha];
  return (await t.db.execute(sql, params)).lastInsertId;
}

async function estDoc(
  estimateId: number,
  kind: string,
  path: string,
  sha: string,
  emailedAt: string | null = null,
): Promise<number> {
  const withCol = (await t.db.select("PRAGMA table_info(estimate_documents)")).some(
    (c) => (c as { name: string }).name === "emailed_at",
  );
  const sql = withCol
    ? `INSERT INTO estimate_documents (estimate_id, kind, archived_path, sha256, emailed_at)
       VALUES (?, ?, ?, ?, ?)`
    : `INSERT INTO estimate_documents (estimate_id, kind, archived_path, sha256)
       VALUES (?, ?, ?, ?)`;
  const params = withCol ? [estimateId, kind, path, sha, emailedAt] : [estimateId, kind, path, sha];
  return (await t.db.execute(sql, params)).lastInsertId;
}

async function rowCount(table: string, id: number): Promise<number> {
  const rows = await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE id = ?`, [
    id,
  ]);
  return rows[0].n;
}

function io(over: Partial<DocumentFileIo> = {}): DocumentFileIo & {
  removeFile: ReturnType<typeof vi.fn>;
} {
  return {
    removeFile: vi.fn(async () => "deleted" as const),
    inBookArchive: (p: string) => p.startsWith(ARCHIVE),
    ...over,
  } as DocumentFileIo & { removeFile: ReturnType<typeof vi.fn> };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof DocumentDeleteError) return e.code;
    throw e;
  }
  return "none";
}

describe("schema v2 backfill (end state after v3)", () => {
  it("marks documents of sent invoices and estimates as emailed, leaves drafts unemailed", async () => {
    t = openTestDb({
      newBook: true,
      modules: ["business"],
      moduleVersions: { business: 1 },
    });
    expect(await t.repos.moduleSchema.version("business")).toBe(1);
    const s = await seed();
    const sent = await invoice(s, "sent", "2026-02-03T10:00:00Z");
    const voided = await invoice(s, "void", null);
    const draft = await invoice(s, "draft", null);
    const sentEst = await estimate(s, "sent", "2026-03-04T11:00:00Z");
    const draftEst = await estimate(s, "draft", null);
    const sentPdf = await invDoc(sent, "pdf", `${ARCHIVE}a.pdf`, "sha-a");
    const sentAtt = await invDoc(sent, "attachment", `${ARCHIVE}a.txt`, "sha-at");
    const voidPdf = await invDoc(voided, "pdf", `${ARCHIVE}v.pdf`, "sha-v");
    const draftPdf = await invDoc(draft, "pdf", `${ARCHIVE}d.pdf`, "sha-d");
    const estPdf = await estDoc(sentEst, "pdf", `${ARCHIVE}e.pdf`, "sha-e");
    const draftEstX = await estDoc(draftEst, "xlsx", `${ARCHIVE}de.xlsx`, "sha-de");

    await t.repos.moduleSchema.apply("business");
    expect(await t.repos.moduleSchema.version("business")).toBe(4);

    const emailed = async (table: string, id: number) =>
      (
        await t.db.select<{ emailed_at: string | null }>(
          `SELECT emailed_at FROM ${table} WHERE id = ?`,
          [id],
        )
      )[0].emailed_at;
    expect(await emailed("invoice_documents", sentPdf)).toBe("2026-02-03T10:00:00Z");
    expect(await emailed("invoice_documents", sentAtt)).toBe("2026-02-03T10:00:00Z");
    // v3 narrowing: a void invoice that never had a send moment keeps no mark on its PDF.
    expect(await emailed("invoice_documents", voidPdf)).toBeNull();
    expect(await emailed("invoice_documents", draftPdf)).toBeNull();
    // The estimate PDF was made after it was sent (default created_at is now), so it is deletable.
    expect(await emailed("estimate_documents", estPdf)).toBeNull();
    expect(await emailed("estimate_documents", draftEstX)).toBeNull();
  });
});

describe("documentDeletable", () => {
  it("is true only for an unemailed pdf or xlsx", () => {
    expect(documentDeletable({ kind: "pdf", emailed_at: null })).toBe(true);
    expect(documentDeletable({ kind: "xlsx", emailed_at: null })).toBe(true);
    expect(documentDeletable({ kind: "pdf", emailed_at: "2026-01-01" })).toBe(false);
    expect(documentDeletable({ kind: "attachment", emailed_at: null })).toBe(false);
  });
});

describe("deleteInvoiceDocument", () => {
  async function setup() {
    t = openTestDb({ newBook: true, modules: ["business"] });
    const s = await seed();
    return { inv: await invoice(s, "draft", null), s };
  }

  it("removes the file, then the row", async () => {
    const { inv } = await setup();
    const id = await invDoc(inv, "pdf", `${ARCHIVE}x.pdf`, "sha-x");
    const fs = io();
    expect(await deleteInvoiceDocument(t.repos, inv, id, fs)).toEqual({
      fileRemoved: true,
      sharedFileKept: false,
    });
    expect(fs.removeFile).toHaveBeenCalledWith(`${ARCHIVE}x.pdf`);
    expect(await rowCount("invoice_documents", id)).toBe(0);
  });

  it("reads, checks and deletes inside one transaction, with the file removed in it (TSD-6)", async () => {
    const { inv } = await setup();
    const id = await invDoc(inv, "pdf", `${ARCHIVE}tx.pdf`, "sha-tx");
    const spy = vi.spyOn(t.repos, "withTransaction");
    const order: string[] = [];
    const fs = io({
      removeFile: vi.fn(async () => {
        order.push("file");
        return "deleted" as const;
      }),
    });
    await deleteInvoiceDocument(t.repos, inv, id, fs);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["file"]);
    expect(await rowCount("invoice_documents", id)).toBe(0);
  });

  it("an estimate document delete also runs in one transaction (TSD-6)", async () => {
    t = openTestDb({ newBook: true, modules: ["business"] });
    const est = await estimate(await seed(), "draft", null);
    const id = await estDoc(est, "pdf", `${ARCHIVE}e.pdf`, "sha-e");
    const spy = vi.spyOn(t.repos, "withTransaction");
    await deleteEstimateDocument(t.repos, est, id, io());
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await rowCount("estimate_documents", id)).toBe(0);
  });

  it("keeps the row when the remover throws and propagates the failure", async () => {
    const { inv } = await setup();
    const id = await invDoc(inv, "pdf", `${ARCHIVE}x.pdf`, "sha-x");
    const fs = io({
      removeFile: vi.fn(async () => {
        throw new Error("share offline");
      }),
    });
    await expect(deleteInvoiceDocument(t.repos, inv, id, fs)).rejects.toThrow("share offline");
    expect(await rowCount("invoice_documents", id)).toBe(1);
  });

  it("refuses by code and never calls the remover", async () => {
    const { inv, s } = await setup();
    const other = await invoice(s, "draft", null);
    const sent = await invDoc(inv, "pdf", `${ARCHIVE}s.pdf`, "sha-s", "2026-01-01T00:00:00Z");
    const att = await invDoc(inv, "attachment", `${ARCHIVE}t.txt`, "sha-t");
    const foreign = await invDoc(other, "pdf", `${ARCHIVE}o.pdf`, "sha-o");
    const fs = io();
    expect(await codeOf(deleteInvoiceDocument(t.repos, inv, sent, fs))).toBe("emailed");
    expect(await codeOf(deleteInvoiceDocument(t.repos, inv, att, fs))).toBe("not_generated");
    expect(await codeOf(deleteInvoiceDocument(t.repos, inv, foreign, fs))).toBe("not_found");
    expect(await codeOf(deleteInvoiceDocument(t.repos, inv, 9999, fs))).toBe("not_found");
    expect(fs.removeFile).not.toHaveBeenCalled();
    expect(await rowCount("invoice_documents", sent)).toBe(1);
    expect(await rowCount("invoice_documents", att)).toBe(1);
    expect(await rowCount("invoice_documents", foreign)).toBe(1);
  });

  it("does not remove a file another row shares by path, in either table", async () => {
    const { inv, s } = await setup();
    const est = await estimate(s, "draft", null);
    const a = await invDoc(inv, "pdf", `${ARCHIVE}same.pdf`, "sha-1");
    await estDoc(est, "pdf", `${ARCHIVE}same.pdf`, "sha-1b");
    const fs = io();
    expect(await deleteInvoiceDocument(t.repos, inv, a, fs)).toEqual({
      fileRemoved: false,
      sharedFileKept: true,
    });
    expect(fs.removeFile).not.toHaveBeenCalled();
    expect(await rowCount("invoice_documents", a)).toBe(0);
  });

  it("does not remove a file another row shares by sha256 under a different path", async () => {
    const { inv } = await setup();
    const a = await invDoc(inv, "pdf", `${ARCHIVE}v1.pdf`, "sha-same");
    await invDoc(inv, "pdf", `${ARCHIVE}v2.pdf`, "sha-same");
    const fs = io();
    expect(await deleteInvoiceDocument(t.repos, inv, a, fs)).toEqual({
      fileRemoved: false,
      sharedFileKept: true,
    });
    expect(fs.removeFile).not.toHaveBeenCalled();
    expect(await rowCount("invoice_documents", a)).toBe(0);
  });

  it("a missing file inside the book archive deletes the row; outside it keeps the row", async () => {
    const { inv } = await setup();
    const inside = await invDoc(inv, "pdf", `${ARCHIVE}gone.pdf`, "sha-g");
    const outside = await invDoc(inv, "pdf", "/other-pc/invoices/gone.pdf", "sha-h");
    const fs = io({ removeFile: vi.fn(async () => "missing" as const) });
    expect(await deleteInvoiceDocument(t.repos, inv, inside, fs)).toEqual({
      fileRemoved: false,
      sharedFileKept: false,
    });
    expect(await rowCount("invoice_documents", inside)).toBe(0);
    expect(await codeOf(deleteInvoiceDocument(t.repos, inv, outside, fs))).toBe("elsewhere");
    expect(await rowCount("invoice_documents", outside)).toBe(1);
  });
});

describe("deleteEstimateDocument", () => {
  it("deletes an unsent estimate file and refuses an emailed one", async () => {
    t = openTestDb({ newBook: true, modules: ["business"] });
    const s = await seed();
    const est = await estimate(s, "draft", null);
    const free = await estDoc(est, "xlsx", `${ARCHIVE}q.xlsx`, "sha-q");
    const sent = await estDoc(est, "pdf", `${ARCHIVE}r.pdf`, "sha-r", "2026-01-01T00:00:00Z");
    const fs = io();
    expect(await deleteEstimateDocument(t.repos, est, free, fs)).toEqual({
      fileRemoved: true,
      sharedFileKept: false,
    });
    expect(await rowCount("estimate_documents", free)).toBe(0);
    expect(await codeOf(deleteEstimateDocument(t.repos, est, sent, fs))).toBe("emailed");
    expect(await codeOf(deleteEstimateDocument(t.repos, est + 1, sent, fs))).toBe("not_found");
    expect(await rowCount("estimate_documents", sent)).toBe(1);
  });
});

describe("markDocumentsEmailed", () => {
  it("marks matching unemailed pdf/xlsx rows in both tables and nothing else", async () => {
    t = openTestDb({ newBook: true, modules: ["business"] });
    const s = await seed();
    const inv = await invoice(s, "draft", null);
    const est = await estimate(s, "draft", null);
    const pdf = await invDoc(inv, "pdf", `${ARCHIVE}m.pdf`, "sha-m");
    const att = await invDoc(inv, "attachment", `${ARCHIVE}m.pdf`, "sha-n");
    const already = await invDoc(inv, "xlsx", `${ARCHIVE}m.xlsx`, "sha-o", "2026-01-01T00:00:00Z");
    const untouched = await invDoc(inv, "pdf", `${ARCHIVE}other.pdf`, "sha-p");
    const ePdf = await estDoc(est, "pdf", `${ARCHIVE}e.pdf`, "sha-q");
    const at = "2026-05-06T07:08:09Z";

    const n = await markDocumentsEmailed(
      t.repos,
      [`${ARCHIVE}m.pdf`, `${ARCHIVE}m.xlsx`, `${ARCHIVE}e.pdf`, "/nowhere.pdf"],
      at,
    );
    expect(n).toBe(2);
    const get = async (table: string, id: number) =>
      (
        await t.db.select<{ emailed_at: string | null }>(
          `SELECT emailed_at FROM ${table} WHERE id = ?`,
          [id],
        )
      )[0].emailed_at;
    expect(await get("invoice_documents", pdf)).toBe(at);
    expect(await get("invoice_documents", att)).toBeNull();
    expect(await get("invoice_documents", already)).toBe("2026-01-01T00:00:00Z");
    expect(await get("invoice_documents", untouched)).toBeNull();
    expect(await get("estimate_documents", ePdf)).toBe(at);
  });
});
