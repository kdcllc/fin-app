import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Repositories } from "../src/core";
import { startStatementArchiveRenames } from "../src/statement-archive-renames";
import { openTestDb, type TestDb } from "./support/test-db";

const renameMock = vi.hoisted(() => vi.fn());
vi.mock("../src/import-archive", () => ({ renameArchivedStatements: renameMock }));

type Summary = { renamed: number; missing: number; errors: number; unchanged: number };

const SHA = "b".repeat(64);
const DIR = "/book/statements/Checking Q/2024";

let t: TestDb;
let accountId: number;
let hashSeq: number;

async function addImport(archivedPath: string, periodEnd: string | null): Promise<number> {
  hashSeq += 1;
  const result = await t.db.execute(
    `INSERT INTO statement_imports (account_id, format, source_file, content_hash, period_end, archived_path, archived_sha256)
     VALUES (?, 'ofx', 'f.ofx', ?, ?, ?, ?)`,
    [accountId, `hash-${hashSeq}`, periodEnd, archivedPath, SHA],
  );
  return result.lastInsertId as number;
}

async function pathOf(id: number): Promise<string | null> {
  const rows = await t.db.select<{ archived_path: string | null }>(
    "SELECT archived_path FROM statement_imports WHERE id = ?",
    [id],
  );
  return rows[0].archived_path;
}

function run(repos: Repositories, readOnly = false): Promise<Summary> {
  return new Promise((resolve) => {
    startStatementArchiveRenames(repos, { readOnly, onSummary: resolve });
  });
}

/** Rename mock: succeeds for forward renames and reverse requests alike. */
function okRename() {
  renameMock.mockImplementation(async (reqs: { from: string; toName: string }[]) =>
    reqs.map((r) => ({
      from: r.from,
      to: `${r.from.slice(0, r.from.lastIndexOf("/") + 1)}${r.toName}`,
      status: "renamed",
      message: null,
    })),
  );
}

beforeEach(async () => {
  renameMock.mockReset();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  hashSeq = 0;
  t = openTestDb();
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  const acct = await t.repos.ledger.insertAccount({
    name: "Checking Q",
    type: "ASSET",
    subtype: "bank",
    parent_id: root!.id,
  });
  accountId = acct.id;
});

afterEach(() => {
  vi.restoreAllMocks();
  t.close();
});

describe("startStatementArchiveRenames", () => {
  it("renames the file and updates the DB path", async () => {
    okRename();
    const id = await addImport(`${DIR}/old.ofx`, "2024-01-31");
    const summary = await run(t.repos);
    expect(summary).toEqual({ renamed: 1, missing: 0, errors: 0, unchanged: 0 });
    expect(renameMock).toHaveBeenCalledWith([
      { from: `${DIR}/old.ofx`, toName: "Checking Q 2024-01.ofx" },
    ]);
    expect(await pathOf(id)).toBe(`${DIR}/Checking Q 2024-01.ofx`);
    expect(console.info).toHaveBeenCalledWith("[statement-archive] renamed 1, missing 0, errors 0");
  });

  it("counts a missing file and leaves the DB untouched", async () => {
    renameMock.mockImplementation(async (reqs: { from: string }[]) =>
      reqs.map((r) => ({ from: r.from, to: null, status: "missing", message: null })),
    );
    const id = await addImport(`${DIR}/old.ofx`, "2024-01-31");
    expect(await run(t.repos)).toEqual({ renamed: 0, missing: 1, errors: 0, unchanged: 0 });
    expect(await pathOf(id)).toBe(`${DIR}/old.ofx`);
  });

  it("requests the reverse rename when the DB update fails", async () => {
    okRename();
    const id = await addImport(`${DIR}/old.ofx`, "2024-01-31");
    const failing = failingRepos(t.repos, () => true);
    expect(await run(failing)).toEqual({ renamed: 0, missing: 0, errors: 1, unchanged: 0 });
    expect(renameMock).toHaveBeenCalledTimes(2);
    expect(renameMock.mock.calls[1][0]).toEqual([
      { from: `${DIR}/Checking Q 2024-01.ofx`, toName: "old.ofx" },
    ]);
    expect(await pathOf(id)).toBe(`${DIR}/old.ofx`);
  });

  it("points every row sharing one archived path at the renamed file", async () => {
    okRename();
    const a = await addImport(`${DIR}/old.ofx`, "2024-01-31");
    const b = await addImport(`${DIR}/old.ofx`, "2024-01-31");
    expect(await run(t.repos)).toEqual({ renamed: 1, missing: 0, errors: 0, unchanged: 0 });
    expect(renameMock.mock.calls[0][0]).toHaveLength(1);
    expect(await pathOf(a)).toBe(`${DIR}/Checking Q 2024-01.ofx`);
    expect(await pathOf(b)).toBe(`${DIR}/Checking Q 2024-01.ofx`);
  });

  it("rolls the first row back and reverses the rename when the second update fails", async () => {
    okRename();
    const a = await addImport(`${DIR}/old.ofx`, "2024-01-31");
    const b = await addImport(`${DIR}/old.ofx`, "2024-01-31");
    let calls = 0;
    const failing = failingRepos(t.repos, () => ++calls === 2);
    expect(await run(failing)).toEqual({ renamed: 0, missing: 0, errors: 1, unchanged: 0 });
    expect(await pathOf(a)).toBe(`${DIR}/old.ofx`);
    expect(await pathOf(b)).toBe(`${DIR}/old.ofx`);
    expect(renameMock.mock.calls[1][0]).toEqual([
      { from: `${DIR}/Checking Q 2024-01.ofx`, toName: "old.ofx" },
    ]);
  });

  it("counts an unchanged result and leaves the DB untouched", async () => {
    renameMock.mockImplementation(async (reqs: { from: string }[]) =>
      reqs.map((r) => ({ from: r.from, to: r.from, status: "unchanged", message: null })),
    );
    const id = await addImport(`${DIR}/old.ofx`, "2024-01-31");
    expect(await run(t.repos)).toEqual({ renamed: 0, missing: 0, errors: 0, unchanged: 1 });
    expect(await pathOf(id)).toBe(`${DIR}/old.ofx`);
  });

  it("does not start a second pass while one is running for the same repos", async () => {
    let release!: () => void;
    renameMock.mockImplementation(
      (reqs: { from: string }[]) =>
        new Promise((resolve) => {
          release = () =>
            resolve(
              reqs.map((r) => ({ from: r.from, to: null, status: "missing", message: null })),
            );
        }),
    );
    await addImport(`${DIR}/old.ofx`, "2024-01-31");
    const done = new Promise<Summary>((resolve) => {
      startStatementArchiveRenames(t.repos, { readOnly: false, onSummary: resolve });
    });
    startStatementArchiveRenames(t.repos, { readOnly: false });
    await vi.waitFor(() => expect(renameMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(renameMock).toHaveBeenCalledTimes(1);
    release();
    await done;
  });

  it("makes no invoke calls when read-only", async () => {
    okRename();
    await addImport(`${DIR}/old.ofx`, "2024-01-31");
    startStatementArchiveRenames(t.repos, { readOnly: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(renameMock).not.toHaveBeenCalled();
  });

  it("makes no invoke call when the plan is empty", async () => {
    await addImport(`${DIR}/Checking Q 2024-01.ofx`, "2024-01-31");
    const summary = await run(t.repos);
    expect(summary).toEqual({ renamed: 0, missing: 0, errors: 0, unchanged: 0 });
    expect(renameMock).not.toHaveBeenCalled();
  });

  it("is idempotent: a second run after success makes no rename calls", async () => {
    okRename();
    await addImport(`${DIR}/old.ofx`, "2024-01-31");
    await run(t.repos);
    renameMock.mockClear();
    expect(await run(t.repos)).toEqual({ renamed: 0, missing: 0, errors: 0, unchanged: 0 });
    expect(renameMock).not.toHaveBeenCalled();
  });

  it("never rejects when the invoke itself fails", async () => {
    renameMock.mockRejectedValue(new Error("ipc down"));
    await addImport(`${DIR}/old.ofx`, "2024-01-31");
    const summary = await run(t.repos);
    expect(summary.errors).toBeGreaterThanOrEqual(1);
    expect(console.warn).toHaveBeenCalled();
  });

  it("stops renaming and writing rows once isLive turns false mid-pass", async () => {
    okRename();
    const id = await addImport(`${DIR}/old.ofx`, "2024-01-31");
    let live = true;
    renameMock.mockImplementationOnce(async (reqs: { from: string; toName: string }[]) => {
      live = false; // the book is switched while the rename request is in flight
      return reqs.map((r) => ({
        from: r.from,
        to: `${DIR}/${r.toName}`,
        status: "renamed",
        message: null,
      }));
    });
    const setArchive = vi.spyOn(t.repos.statements, "setArchive");
    const onSummary = vi.fn();
    startStatementArchiveRenames(t.repos, { readOnly: false, isLive: () => live, onSummary });
    await vi.waitFor(() => expect(renameMock).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 50));
    expect(setArchive).not.toHaveBeenCalled();
    expect(onSummary).not.toHaveBeenCalled();
    expect(await pathOf(id)).toBe(`${DIR}/old.ofx`);
    expect(renameMock.mock.calls[1][0]).toEqual([
      { from: `${DIR}/Checking Q 2024-01.ofx`, toName: "old.ofx" },
    ]);
  });
});

/** Wraps repos so `setArchive` inside a transaction throws when `shouldFail()` says so. */
function failingRepos(base: Repositories, shouldFail: () => boolean): Repositories {
  return {
    ...base,
    withTransaction: (work) =>
      base.withTransaction((tx) =>
        work({
          ...tx,
          statements: {
            ...tx.statements,
            setArchive: async (id, archive) => {
              if (shouldFail()) throw new Error("db boom");
              await tx.statements.setArchive(id, archive);
            },
          },
        }),
      ),
  };
}
