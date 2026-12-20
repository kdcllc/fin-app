/**
 * Deleting a bill or insurance document deletes its file too, unless another document uses
 * the same stored file. The Rust command is mocked here; its own tests cover the disk side.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openTestDb, type TestDb } from "./support/test-db";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import { removeLibraryDocument } from "../src/bill-library";

let t: TestDb;
const deleted: string[] = [];

beforeEach(() => {
  t = openTestDb();
  deleted.length = 0;
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (cmd, args = {}) => {
    if (cmd === "bills_delete_file") {
      deleted.push(String(args.relativePath));
      return true;
    }
    return undefined; // bills_write_index
  });
});
afterEach(() => t.close());

async function billDoc(path: string, sha: string, month = "2026-03") {
  const payee =
    (await t.repos.payees.list()).find((p) => p.name === "Northwind Power") ??
    (await t.repos.payees.insert({ name: "Northwind Power" }));
  const bill = await t.repos.bills.upsertBill(payee.id, month);
  const { document } = await t.repos.bills.addDocument(bill.id, {
    kind: "statement",
    archived_path: path,
    sha256: sha,
    original_name: "scan.pdf",
    source: "upload",
  });
  return document;
}

describe("removeLibraryDocument", () => {
  it("deletes the record, then its file, and rewrites the index files", async () => {
    const doc = await billDoc("bills/Northwind Power/2026/03-2026-statement.pdf", "a".repeat(64));
    const out = await removeLibraryDocument(t.repos, "bill", doc);
    expect(out).toEqual({ fileDeleted: true });
    expect(deleted).toEqual(["bills/Northwind Power/2026/03-2026-statement.pdf"]);
    expect(await t.repos.bills.listDocuments(doc.bill_id)).toEqual([]);
    expect(mocks.invoke.mock.calls.filter((c) => c[0] === "bills_write_index")).toHaveLength(2);
  });

  it("keeps a file another document still uses", async () => {
    const path = "bills/Northwind Power/2026/03-2026-statement.pdf";
    const first = await billDoc(path, "b".repeat(64));
    await billDoc(path, "c".repeat(64), "2026-04");
    expect(await t.repos.bills.documentsAtPath(path)).toBe(2);
    const out = await removeLibraryDocument(t.repos, "bill", first);
    expect(out.fileDeleted).toBe(false);
    expect(out.fileNote).toMatch(/another document uses the same file/);
    expect(deleted).toEqual([]);
    expect(await t.repos.bills.documentsAtPath(path)).toBe(1);
  });

  it("says why when the file cannot be deleted, after removing the record", async () => {
    const doc = await billDoc("bills/Northwind Power/2026/03-2026-statement.pdf", "d".repeat(64));
    mocks.invoke.mockImplementation(async (cmd) => {
      if (cmd === "bills_delete_file") throw new Error("the file is open in another program");
      return undefined;
    });
    const out = await removeLibraryDocument(t.repos, "bill", doc);
    expect(out.fileDeleted).toBe(false);
    expect(out.fileNote).toBe(
      "The file could not be deleted and stays at bills/Northwind Power/2026/03-2026-statement.pdf: the file is open in another program",
    );
    expect(await t.repos.bills.listDocuments(doc.bill_id)).toEqual([]);
  });

  it("deletes an insurance document's file, and refuses an unknown document", async () => {
    const policy = await t.repos.insurance.createPolicy({
      insurer: "Harbor Mutual",
      label: "Home",
    });
    const { document } = await t.repos.insurance.addDocument(policy.id, {
      kind: "declarations",
      archived_path: "insurance/Harbor Mutual/Home/declarations.pdf",
      sha256: "e".repeat(64),
      original_name: "d.pdf",
      source: "upload",
    });
    expect(await t.repos.bills.documentsAtPath(document.archived_path)).toBe(1);
    expect((await removeLibraryDocument(t.repos, "insurance", document)).fileDeleted).toBe(true);
    expect(deleted).toEqual(["insurance/Harbor Mutual/Home/declarations.pdf"]);
    await expect(removeLibraryDocument(t.repos, "insurance", document)).rejects.toThrow(
      /no longer exists/,
    );
    expect(deleted).toHaveLength(1);
  });
});
