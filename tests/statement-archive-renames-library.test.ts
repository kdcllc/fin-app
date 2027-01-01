import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Repositories } from "../src/core";
import { startStatementArchiveRenames } from "../src/statement-archive-renames";
import { openTestDb, type TestDb } from "./support/test-db";

const renameMock = vi.hoisted(() => vi.fn());
vi.mock("../src/import-archive", () => ({ renameArchivedStatements: renameMock }));

const DIR = "/book/statements/Checking Q/2024";
let t: TestDb;
let accountId: number;

function run(repos: Repositories): Promise<{ renamed: number; errors: number }> {
  return new Promise((resolve) => {
    startStatementArchiveRenames(repos, { readOnly: false, onSummary: resolve });
  });
}

async function libraryPath(): Promise<string> {
  const rows = await t.repos.statementLibrary.listAll();
  return rows[0].archivedPath;
}

beforeEach(async () => {
  renameMock.mockReset();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  renameMock.mockImplementation(async (reqs: { from: string; toName: string }[]) =>
    reqs.map((r) => ({
      from: r.from,
      to: `${r.from.slice(0, r.from.lastIndexOf("/") + 1)}${r.toName}`,
      status: "renamed",
      message: null,
    })),
  );
  t = openTestDb();
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  accountId = (
    await t.repos.ledger.insertAccount({
      name: "Checking Q",
      type: "ASSET",
      subtype: "bank",
      parent_id: root!.id,
    })
  ).id;
  await t.db.execute(
    `INSERT INTO statement_imports (account_id, format, source_file, content_hash, period_end, archived_path, archived_sha256)
     VALUES (?, 'ofx', 'f.ofx', 'h1', '2024-01-31', ?, ?)`,
    [accountId, `${DIR}/old.ofx`, "c".repeat(64)],
  );
  await t.repos.statementLibrary.add({
    accountId,
    periodMonth: "2024-01",
    archivedPath: `${DIR}/old.ofx`,
    sha256: "c".repeat(64),
    originalName: "old.ofx",
    source: "import",
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  t.close();
});

describe("archive rename pass and the statement library", () => {
  it("repaths the library row with the import row", async () => {
    const summary = await run(t.repos);
    expect(summary.renamed).toBe(1);
    expect(await libraryPath()).toBe(`${DIR}/Checking Q 2024-01.ofx`);
  });

  it("rolls the library repath back when the transaction fails afterwards", async () => {
    const failing: Repositories = {
      ...t.repos,
      withTransaction: (work) =>
        t.repos.withTransaction(async (tx) => {
          const result = await work({
            ...tx,
            statementLibrary: {
              ...tx.statementLibrary,
              repath: async (from, to) => {
                await tx.statementLibrary.repath(from, to);
                throw new Error("db boom");
              },
            },
          });
          return result;
        }),
    };
    const summary = await run(failing);
    expect(summary.errors).toBe(1);
    expect(await libraryPath()).toBe(`${DIR}/old.ofx`);
  });
});

describe("rename pass: uploads and renamed accounts", () => {
  it("renames an upload row's file to the account's current name and repaths it", async () => {
    await t.db.execute("DELETE FROM statement_files");
    await t.db.execute("DELETE FROM statement_imports");
    await t.repos.statementLibrary.add({
      accountId,
      periodMonth: "2024-03",
      archivedPath: `${DIR}/Former Name 2024-03.pdf`,
      sha256: "d".repeat(64),
      originalName: "Former Name 2024-03.pdf",
      source: "upload",
    });
    const summary = await run(t.repos);
    expect(summary.renamed).toBe(1);
    expect(renameMock).toHaveBeenCalledWith([
      { from: `${DIR}/Former Name 2024-03.pdf`, toName: "Checking Q 2024-03.pdf" },
    ]);
    expect(await libraryPath()).toBe(`${DIR}/Checking Q 2024-03.pdf`);
  });

  it("leaves an upload without a month alone", async () => {
    await t.db.execute("DELETE FROM statement_files");
    await t.db.execute("DELETE FROM statement_imports");
    await t.repos.statementLibrary.add({
      accountId,
      archivedPath: `${DIR}/scan.pdf`,
      sha256: "d".repeat(64),
      originalName: "scan.pdf",
      source: "upload",
    });
    await run(t.repos);
    expect(renameMock).not.toHaveBeenCalled();
    expect(await libraryPath()).toBe(`${DIR}/scan.pdf`);
  });

  it("records the folder files sit in under an older account name", async () => {
    await t.db.execute("DELETE FROM statement_files");
    await t.db.execute("DELETE FROM statement_imports");
    await t.repos.statementLibrary.add({
      accountId,
      periodMonth: "2024-03",
      archivedPath: "/book/statements/Former Name/2024/Former Name 2024-03.pdf",
      sha256: "d".repeat(64),
      originalName: "Former Name 2024-03.pdf",
      source: "upload",
    });
    await t.repos.statementLibrary.add({
      accountId,
      periodMonth: "2024-04",
      archivedPath: `${DIR}/Checking Q 2024-04.pdf`,
      sha256: "e".repeat(64),
      originalName: "Checking Q 2024-04.pdf",
      source: "upload",
    });
    await run(t.repos);
    expect(await t.repos.statementLibrary.listFolderAliases(accountId)).toEqual(["Former Name"]);
  });
});
