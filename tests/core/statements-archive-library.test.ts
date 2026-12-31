/** An undone import's archived file stays while a statement-library row still needs it. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  deleteUndoneStatementImport,
  prepareUndoneImportDelete,
  undoStatementImport,
  type StatementCommitInput,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const SHA = "e".repeat(64);
const PATH = "/book/statements/Test Acct/2025/fir-jan.ofx";

let t: TestDb;
let accountId: number;

function input(hash: string): StatementCommitInput {
  return {
    account_id: accountId,
    format: "ofx",
    source_file: `fir-${hash}.ofx`,
    content_hash: hash,
    period_start: "2025-01-01",
    period_end: "2025-01-31",
    ledger_balance: null,
    statement_key: null,
    csv_profile: null,
    payees_to_create: [],
    created: [],
    linked: [],
    ignored: [],
    skipped_count: 0,
    unparsed_count: 0,
  };
}

/** A committed, archived, undone import with its own library row (as the import path will make). */
async function undoneImport(hash: string, path = PATH, sha = SHA): Promise<number> {
  const id = (await t.repos.statements.commitImport(input(hash))).import_id;
  await t.repos.statements.setArchive(id, { archived_path: path, archived_sha256: sha });
  await t.repos.statementLibrary.add({
    accountId,
    archivedPath: path,
    sha256: sha,
    originalName: "fir-jan.ofx",
    source: "import",
    importId: id,
    periodMonth: "2025-01",
  });
  await undoStatementImport(t.repos, id);
  return id;
}

async function libraryRows(): Promise<{ import_id: number | null }[]> {
  return t.db.select("SELECT import_id FROM statement_files ORDER BY id");
}

beforeEach(async () => {
  t = openTestDb();
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  accountId = (
    await t.repos.ledger.insertAccount({
      name: "Test Acct",
      type: "ASSET",
      subtype: "bank",
      parent_id: root!.id,
    })
  ).id;
});
afterEach(() => t.close());

describe("deleting an undone import with library rows", () => {
  it("removes the import's own library row and chunks and does not keep the file", async () => {
    const id = await undoneImport("h1");
    const fileId = (await t.repos.statementLibrary.listAll())[0].id;
    await t.repos.statementLibrary.replaceChunks(fileId, "m", [
      { page: 1, ordinal: 0, text: "x", embedding: new Float32Array([1]) },
    ]);
    expect((await prepareUndoneImportDelete(t.repos, id)).sharedWithOthers).toBe(false);
    await deleteUndoneStatementImport(t.repos, id);
    expect(await libraryRows()).toEqual([]);
    expect(await t.db.select("SELECT * FROM statement_chunks")).toEqual([]);
  });

  it("keeps the file when an upload library row has the same path or sha", async () => {
    const id = await undoneImport("h1");
    await t.repos.statementLibrary.add({
      accountId,
      archivedPath: PATH,
      sha256: "f".repeat(64),
      originalName: "up.ofx",
      source: "upload",
    });
    expect((await prepareUndoneImportDelete(t.repos, id)).sharedWithOthers).toBe(true);
    await deleteUndoneStatementImport(t.repos, id);
    const rows = await t.repos.statementLibrary.listAll();
    expect(rows.map((f) => f.source)).toEqual(["upload"]);
  });

  it("keeps the file when another import's library row has the same sha", async () => {
    const id = await undoneImport("h1");
    const other = (await t.repos.statements.commitImport(input("h2"))).import_id;
    await t.repos.statementLibrary.add({
      accountId: accountId,
      archivedPath: "/book/statements/Test Acct/2025/other.ofx",
      sha256: "9".repeat(64),
      originalName: "other.ofx",
      source: "import",
      importId: other,
    });
    // a library row of another import that carries this import's sha under a second account
    const root = await t.repos.ledger.getSystemAccount("root_asset");
    const acct2 = (
      await t.repos.ledger.insertAccount({
        name: "Second",
        type: "ASSET",
        subtype: "bank",
        parent_id: root!.id,
      })
    ).id;
    await t.repos.statementLibrary.add({
      accountId: acct2,
      archivedPath: "/elsewhere/copy.ofx",
      sha256: SHA,
      originalName: "copy.ofx",
      source: "import",
      importId: other,
    });
    expect((await prepareUndoneImportDelete(t.repos, id)).sharedWithOthers).toBe(true);
  });

  it("does not delete a library row of a live (not undone) import", async () => {
    const id = (await t.repos.statements.commitImport(input("h1"))).import_id;
    await t.repos.statements.setArchive(id, { archived_path: PATH, archived_sha256: SHA });
    await t.repos.statementLibrary.add({
      accountId,
      archivedPath: PATH,
      sha256: SHA,
      originalName: "fir-jan.ofx",
      source: "import",
      importId: id,
    });
    expect(await t.repos.statements.deleteUndoneImport(id)).toBe(false);
    expect(await libraryRows()).toHaveLength(1);
  });
});
