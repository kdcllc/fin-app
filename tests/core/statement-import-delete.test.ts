import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  StatementImportError,
  deleteUndoneStatementImport,
  prepareUndoneImportDelete,
  undoStatementImport,
  type StatementCommitInput,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);
const PATH_ONE = "/book/statements/Test Acct/2025/spruce-jan.pdf";
const PATH_TWO = "/mnt/share/statements/Test Acct/2025/spruce-jan.pdf";

let t: TestDb;
let accountId: number;

function input(hash: string): StatementCommitInput {
  return {
    account_id: accountId,
    format: "ofx",
    source_file: `spruce-${hash}.ofx`,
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

/** A committed import with an archive; optionally undone. */
async function makeImport(
  hash: string,
  archive: { path: string; sha: string } | null,
  undone: boolean,
): Promise<number> {
  const result = await t.repos.statements.commitImport(input(hash));
  const id = result.import_id;
  if (archive !== null) {
    await t.repos.statements.setArchive(id, {
      archived_path: archive.path,
      archived_sha256: archive.sha,
    });
  }
  if (undone) await undoStatementImport(t.repos, id);
  return id;
}

async function ids(): Promise<number[]> {
  return (await t.repos.statements.listImports()).map((r) => r.id).sort((a, b) => a - b);
}

beforeEach(async () => {
  t = openTestDb();
  t.applyRemainingMigrations();
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  if (root === null) throw new Error("missing root_asset");
  accountId = (
    await t.repos.ledger.insertAccount({
      name: "Test Acct",
      type: "ASSET",
      subtype: "bank",
      parent_id: root.id,
    })
  ).id;
});

afterEach(() => t.close());

describe("deleting an undone statement import", () => {
  it("deletes an undone row and returns its archived path", async () => {
    const id = await makeImport("h1", { path: PATH_ONE, sha: SHA_A }, true);
    const prep = await prepareUndoneImportDelete(t.repos, id);
    expect(prep).toEqual({ archivedPath: PATH_ONE, sharedWithOthers: false });
    await deleteUndoneStatementImport(t.repos, id);
    expect(await ids()).toEqual([]);
  });

  it("returns a null path for an undone import without an archive", async () => {
    const id = await makeImport("h1", null, true);
    expect(await prepareUndoneImportDelete(t.repos, id)).toEqual({
      archivedPath: null,
      sharedWithOthers: false,
    });
  });

  it("refuses an active import and keeps it", async () => {
    const id = await makeImport("h1", { path: PATH_ONE, sha: SHA_A }, false);
    await expect(prepareUndoneImportDelete(t.repos, id)).rejects.toThrow(
      "Only an undone import can be deleted.",
    );
    await expect(deleteUndoneStatementImport(t.repos, id)).rejects.toBeInstanceOf(
      StatementImportError,
    );
    expect(await ids()).toEqual([id]);
  });

  it("refuses a missing id", async () => {
    await expect(prepareUndoneImportDelete(t.repos, 999)).rejects.toThrow(
      "Only an undone import can be deleted.",
    );
    await expect(deleteUndoneStatementImport(t.repos, 999)).rejects.toThrow(
      "Only an undone import can be deleted.",
    );
  });

  it("detects a file shared with an active import by path and keeps that import", async () => {
    const undone = await makeImport("h1", { path: PATH_ONE, sha: SHA_A }, true);
    const active = await makeImport("h2", { path: PATH_ONE, sha: SHA_A }, false);
    expect((await prepareUndoneImportDelete(t.repos, undone)).sharedWithOthers).toBe(true);
    await deleteUndoneStatementImport(t.repos, undone);
    expect(await ids()).toEqual([active]);
  });

  it("detects the same content under a different path string", async () => {
    const undone = await makeImport("h1", { path: PATH_ONE, sha: SHA_A }, true);
    await makeImport("h2", { path: PATH_TWO, sha: SHA_A }, false);
    const prep = await prepareUndoneImportDelete(t.repos, undone);
    expect(prep).toEqual({ archivedPath: PATH_ONE, sharedWithOthers: true });
  });

  it("is not shared when only the file name matches", async () => {
    const undone = await makeImport("h1", { path: PATH_ONE, sha: SHA_A }, true);
    await makeImport("h2", { path: PATH_TWO, sha: SHA_B }, false);
    expect((await prepareUndoneImportDelete(t.repos, undone)).sharedWithOthers).toBe(false);
  });

  it("reads the archived path fresh from the database after a rename", async () => {
    const id = await makeImport("h1", { path: PATH_ONE, sha: SHA_C }, true);
    await t.db.execute("UPDATE statement_imports SET archived_path = ? WHERE id = ?", [
      PATH_TWO,
      id,
    ]);
    expect((await prepareUndoneImportDelete(t.repos, id)).archivedPath).toBe(PATH_TWO);
  });
});
