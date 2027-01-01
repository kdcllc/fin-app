/** statementLibrary repository on an invented book (migration 0050). */
import { afterEach, describe, expect, it } from "vitest";
import {
  StatementFileNotFoundError,
  StatementLibraryError,
  createStatementLibraryRepo,
  type Database,
  type StatementChunkInput,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
afterEach(() => t.close());

const sha = (c: string) => c.repeat(64);

async function account(name: string): Promise<number> {
  const root = (await t.repos.ledger.getSystemAccount("root_asset"))!;
  return (
    await t.repos.ledger.insertAccount({ name, type: "ASSET", subtype: "bank", parent_id: root.id })
  ).id;
}

function ck(page: number, ordinal: number, v: number[]): StatementChunkInput {
  return { page, ordinal, text: `text ${page}-${ordinal}`, embedding: new Float32Array(v) };
}

describe("schema", () => {
  it("applies on a fresh book and on a v49 legacy book, keeping legacy data", async () => {
    for (const opts of [undefined, { upToVersion: 49 }] as const) {
      t = openTestDb(opts);
      let legacyAccount = 0;
      if (opts !== undefined) {
        const [root] = await t.db.select<{ id: number }>(
          "SELECT id FROM accounts WHERE system_role = 'root_asset'",
        );
        legacyAccount = (
          await t.db.execute(
            "INSERT INTO accounts (name, type, subtype, parent_id) VALUES ('Legacy Alder', 'ASSET', 'bank', ?)",
            [root.id],
          )
        ).lastInsertId;
        await t.db.execute(
          `INSERT INTO statement_imports (account_id, format, source_file, content_hash, period_end, archived_path, archived_sha256)
           VALUES (?, 'ofx', 'old.ofx', 'legacy-hash', '2024-12-31', '/book/statements/Legacy Alder/2024/old.ofx', ?)`,
          [legacyAccount, sha("9")],
        );
        t.applyRemainingMigrations();
      }
      const names = (
        await t.db.select<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      ).map((r) => r.name);
      expect(names).toContain("statement_files");
      expect(names).toContain("statement_chunks");
      if (opts !== undefined) {
        // The legacy rows survive the upgrade and feed the new table.
        const accounts = await t.db.select<{ name: string }>(
          "SELECT name FROM accounts WHERE id = ?",
          [legacyAccount],
        );
        expect(accounts).toEqual([{ name: "Legacy Alder" }]);
        expect(await t.repos.statementLibrary.backfillFromImports(legacyAccount)).toEqual({
          added: 1,
          skipped: 0,
        });
        const [row] = await t.repos.statementLibrary.listByAccount(legacyAccount);
        expect(row).toMatchObject({
          periodMonth: "2024-12",
          originalName: "old.ofx",
          monthGuessFailedHash: null,
        });
      }
      t.close();
    }
    t = openTestDb();
  });

  it("rejects a duplicate account+sha256 and a bad month", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const ins = (month: string | null, s: string) =>
      t.db.execute(
        "INSERT INTO statement_files (account_id, period_month, archived_path, sha256, original_name, source) VALUES (?, ?, 'p', ?, 'n', 'upload')",
        [a, month, s],
      );
    await ins("2025-01", sha("a"));
    await expect(ins("2025-02", sha("a"))).rejects.toThrow();
    await expect(ins("2025-1", sha("b"))).rejects.toThrow();
    await expect(ins("2025/01", sha("c"))).rejects.toThrow();
    await ins(null, sha("d"));
  });
});

describe("files", () => {
  it("adds, deduplicates and lists in month order", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const r = t.repos.statementLibrary;
    const base = {
      accountId: a,
      archivedPath: "/b/x.pdf",
      originalName: "x.pdf",
      source: "upload" as const,
    };
    const f1 = await r.add({ ...base, sha256: sha("1"), periodMonth: "2025-03" });
    expect(f1.deduplicated).toBe(false);
    expect(f1.file).toMatchObject({ accountId: a, periodMonth: "2025-03", importId: null });
    const again = await r.add({ ...base, sha256: sha("1"), archivedPath: "/other.pdf" });
    expect(again).toMatchObject({ deduplicated: true });
    expect(again.file.id).toBe(f1.file.id);
    const f2 = await r.add({ ...base, sha256: sha("2"), periodMonth: "2025-01" });
    const f3 = await r.add({ ...base, sha256: sha("3") });
    expect((await r.listByAccount(a)).map((f) => f.id)).toEqual([
      f3.file.id,
      f2.file.id,
      f1.file.id,
    ]);
    expect(await r.listAll()).toHaveLength(3);
    expect(await r.get(f1.file.id)).toEqual(f1.file);
    expect(await r.get(999)).toBeNull();
    await expect(
      r.add({ ...base, sha256: sha("4"), periodMonth: "2025-13" }),
    ).rejects.toBeInstanceOf(StatementLibraryError);
  });

  it("validates setMonth and setEndingBalance", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const r = t.repos.statementLibrary;
    const { file } = await r.add({
      accountId: a,
      archivedPath: "/b/x.pdf",
      sha256: sha("1"),
      originalName: "x.pdf",
      source: "upload",
    });
    await r.setMonth(file.id, "2024-11");
    await r.setEndingBalance(file.id, -12345);
    expect(await r.get(file.id)).toMatchObject({
      periodMonth: "2024-11",
      endingBalanceCents: -12345,
    });
    await expect(r.setMonth(file.id, "2024-1")).rejects.toBeInstanceOf(StatementLibraryError);
    await expect(r.setMonth(file.id, "2024-00")).rejects.toBeInstanceOf(StatementLibraryError);
    await expect(r.setEndingBalance(file.id, 10.5)).rejects.toBeInstanceOf(StatementLibraryError);
    await r.setMonth(file.id, null);
    await r.setEndingBalance(file.id, null);
    expect(await r.get(file.id)).toMatchObject({ periodMonth: null, endingBalanceCents: null });
  });

  it("repaths every row at a path and reports the count", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const b = await account("Birch");
    const r = t.repos.statementLibrary;
    for (const [acct, s] of [
      [a, "1"],
      [b, "1"],
      [a, "2"],
    ] as const) {
      await r.add({
        accountId: acct,
        archivedPath: s === "1" ? "/old/x.pdf" : "/old/y.pdf",
        sha256: sha(s),
        originalName: "x.pdf",
        source: "upload",
      });
    }
    expect(await r.repath("/old/x.pdf", "/new/x.pdf")).toBe(2);
    expect(await r.repath("/old/x.pdf", "/new/z.pdf")).toBe(0);
    expect((await r.listAll()).map((f) => f.archivedPath).sort()).toEqual([
      "/new/x.pdf",
      "/new/x.pdf",
      "/old/y.pdf",
    ]);
  });
});

describe("chunks", () => {
  it("replaces chunks atomically, sets index fields and clears the error", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const r = t.repos.statementLibrary;
    const { file } = await r.add({
      accountId: a,
      archivedPath: "/b/x.pdf",
      sha256: sha("1"),
      originalName: "x.pdf",
      source: "upload",
      periodMonth: "2025-02",
    });
    await r.setIndexError(file.id, "boom");
    expect((await r.get(file.id))?.indexError).toBe("boom");
    await r.replaceChunks(file.id, "embed-a", [ck(1, 0, [1, 0.5]), ck(2, 1, [0, 1])], 2);
    let got = await r.get(file.id);
    expect(got).toMatchObject({ indexedModel: "embed-a", indexError: null, pageCount: 2 });
    expect(got?.indexedAt).not.toBeNull();
    const rows = await r.chunks({});
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      fileId: file.id,
      page: 1,
      ordinal: 0,
      model: "embed-a",
      dims: 2,
      accountId: a,
      accountName: "Alder",
      periodMonth: "2025-02",
      archivedPath: "/b/x.pdf",
      originalName: "x.pdf",
    });
    expect(Array.from(rows[0].embedding)).toEqual([1, 0.5]);

    // a failing replace leaves the old chunks and index fields in place
    await expect(
      r.replaceChunks(file.id, "embed-b", [ck(0, 0, [1]), ck(1, 1, [1])]),
    ).rejects.toThrow();
    expect(await r.chunks({})).toHaveLength(2);
    got = await r.get(file.id);
    expect(got?.indexedModel).toBe("embed-a");

    await r.replaceChunks(file.id, "embed-b", [ck(1, 0, [3])]);
    expect((await r.get(file.id))?.pageCount).toBe(2);
    expect(await r.chunks({})).toHaveLength(1);
  });

  it("filters by account and inclusive month range; NULL months only without a bound", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const b = await account("Birch");
    const r = t.repos.statementLibrary;
    const mk = async (acct: number, s: string, month: string | null) => {
      const { file } = await r.add({
        accountId: acct,
        archivedPath: `/b/${s}.pdf`,
        sha256: sha(s),
        originalName: `${s}.pdf`,
        source: "upload",
        periodMonth: month,
      });
      await r.replaceChunks(file.id, "m", [ck(1, 0, [1, 0])]);
      return file.id;
    };
    const f1 = await mk(a, "1", "2025-01");
    const f2 = await mk(a, "2", "2025-02");
    const f3 = await mk(a, "3", "2025-03");
    const f4 = await mk(a, "4", null);
    const f5 = await mk(b, "5", "2025-02");
    const ids = async (f: Parameters<typeof r.chunks>[0]) =>
      (await r.chunks(f)).map((c) => c.fileId);
    expect(await ids({})).toEqual([f1, f2, f3, f4, f5]);
    expect(await ids({ accountId: a })).toEqual([f1, f2, f3, f4]);
    expect(await ids({ accountId: a, fromMonth: "2025-02", toMonth: "2025-03" })).toEqual([f2, f3]);
    expect(await ids({ fromMonth: "2025-02" })).toEqual([f2, f3, f5]);
    expect(await ids({ toMonth: "2025-01" })).toEqual([f1]);
  });

  it("remove deletes the row and its chunks", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const r = t.repos.statementLibrary;
    const { file } = await r.add({
      accountId: a,
      archivedPath: "/b/x.pdf",
      sha256: sha("1"),
      originalName: "x.pdf",
      source: "upload",
    });
    await r.replaceChunks(file.id, "m", [ck(1, 0, [1])]);
    await r.remove(file.id);
    expect(await r.get(file.id)).toBeNull();
    expect(await t.db.select("SELECT * FROM statement_chunks")).toEqual([]);
  });

  it("needingIndex lists files never indexed or indexed with another model", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const r = t.repos.statementLibrary;
    const mk = async (s: string) =>
      (
        await r.add({
          accountId: a,
          archivedPath: `/b/${s}.pdf`,
          sha256: sha(s),
          originalName: `${s}.pdf`,
          source: "upload",
        })
      ).file.id;
    const f1 = await mk("1");
    const f2 = await mk("2");
    const f3 = await mk("3");
    await r.replaceChunks(f1, "m1", []);
    await r.replaceChunks(f2, "m2", []);
    expect((await r.needingIndex("m1")).map((f) => f.id)).toEqual([f2, f3]);
    expect((await r.needingIndex("m3")).map((f) => f.id)).toEqual([f1, f2, f3]);
  });
});

describe("backfillFromImports", () => {
  it("adds one row per archived, not undone import, once", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const ins = async (
      n: number,
      path: string | null,
      hash: string | null,
      end: string | null,
      undone: boolean,
    ) => {
      await t.db.execute(
        `INSERT INTO statement_imports (account_id, format, source_file, content_hash, period_end, archived_path, archived_sha256, undone_at)
         VALUES (?, 'ofx', ?, ?, ?, ?, ?, ?)`,
        [a, `s${n}.ofx`, `h${n}`, end, path, hash, undone ? "2025-05-01 00:00:00" : null],
      );
    };
    await ins(1, "/book/statements/Alder/2025/jan.ofx", sha("1"), "2025-01-31", false);
    await ins(2, "/book/statements/Alder/2025/feb.ofx", sha("2"), null, false);
    await ins(3, "/book/statements/Alder/2025/mar.ofx", sha("3"), "2025-03-31", true);
    await ins(4, null, null, "2025-04-30", false);
    await ins(5, "/book/statements/Alder/2025/jan2.ofx", sha("1"), "2025-01-31", false);
    const r = t.repos.statementLibrary;
    expect(await r.backfillFromImports()).toEqual({ added: 2, skipped: 1 });
    expect(await r.backfillFromImports()).toEqual({ added: 0, skipped: 3 });
    const files = await r.listByAccount(a);
    expect(files.map((f) => [f.originalName, f.periodMonth, f.source])).toEqual([
      ["feb.ofx", null, "import"],
      ["jan.ofx", "2025-01", "import"],
    ]);
    expect(files.every((f) => f.importId !== null)).toBe(true);
  });
});

describe("dismissed list and per-account backfill", () => {
  async function insImport(
    n: number,
    accountId: number,
    path: string,
    hash: string,
  ): Promise<void> {
    await t.db.execute(
      `INSERT INTO statement_imports (id, account_id, format, source_file, content_hash, archived_path, archived_sha256)
       VALUES (?, ?, 'ofx', ?, ?, ?, ?)`,
      [n, accountId, `s${n}.ofx`, `h${n}`, path, hash],
    );
  }

  it("backfills only the given account and skips dismissed imports", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const b = await account("Birch");
    await insImport(1, a, "/book/statements/Alder/2025/a1.ofx", sha("1"));
    await insImport(2, a, "/book/statements/Alder/2025/a2.ofx", sha("2"));
    await insImport(3, b, "/book/statements/Birch/2025/b1.ofx", sha("3"));
    const r = t.repos.statementLibrary;
    await r.dismiss(a, sha("2"));
    expect(await r.backfillFromImports(a)).toEqual({ added: 1, skipped: 1 });
    expect(await r.listByAccount(b)).toEqual([]);
    expect(await r.backfillFromImports()).toEqual({ added: 1, skipped: 2 });
    expect((await r.listByAccount(b)).length).toBe(1);
  });

  it("remove dismisses, add undismisses", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const r = t.repos.statementLibrary;
    const input = {
      accountId: a,
      archivedPath: "/b/x.pdf",
      sha256: sha("e"),
      originalName: "x.pdf",
      source: "upload" as const,
    };
    const { file } = await r.add(input);
    expect((await r.listDismissed(a)).size).toBe(0);
    await r.remove(file.id);
    expect([...(await r.listDismissed(a))]).toEqual([sha("e")]);
    expect((await r.listDismissed(a + 100)).size).toBe(0);
    await r.add(input);
    expect((await r.listDismissed(a)).size).toBe(0);
    await r.dismiss(a, sha("f"));
    await r.undismiss(a, sha("f"));
    expect((await r.listDismissed(a)).size).toBe(0);
  });

  it("reads malformed stored JSON as empty", async () => {
    t = openTestDb();
    const a = await account("Alder");
    for (const bad of ["not json", "[1,2]", "null", '{"1": "x"}']) {
      await t.db.execute(
        "INSERT INTO book_settings (key, value) VALUES ('statement_library_dismissed', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [bad],
      );
      expect((await t.repos.statementLibrary.listDismissed(a)).size).toBe(0);
    }
  });
});

describe("missing ids, corrupt embeddings and the month-guess marker", () => {
  async function oneFile(): Promise<number> {
    t = openTestDb();
    const a = await account("Alder");
    return (
      await t.repos.statementLibrary.add({
        accountId: a,
        archivedPath: "/b/x.pdf",
        sha256: sha("1"),
        originalName: "x.pdf",
        source: "upload",
      })
    ).file.id;
  }

  it("setMonth, setEndingBalance and setMonthGuessFailed throw NotFound for a missing id", async () => {
    await oneFile();
    const r = t.repos.statementLibrary;
    await expect(r.setMonth(999, "2025-01")).rejects.toBeInstanceOf(StatementFileNotFoundError);
    await expect(r.setEndingBalance(999, 100)).rejects.toBeInstanceOf(StatementFileNotFoundError);
    await expect(r.setMonthGuessFailed(999, sha("1"))).rejects.toBeInstanceOf(
      StatementFileNotFoundError,
    );
    // It is still a StatementLibraryError for existing callers.
    await expect(r.setMonth(999, "2025-01")).rejects.toBeInstanceOf(StatementLibraryError);
  });

  it("stores and clears the failed month-guess hash", async () => {
    const id = await oneFile();
    const r = t.repos.statementLibrary;
    expect((await r.get(id))?.monthGuessFailedHash).toBeNull();
    await r.setMonthGuessFailed(id, sha("1"));
    expect((await r.get(id))?.monthGuessFailedHash).toBe(sha("1"));
    await r.setMonthGuessFailed(id, null);
    expect((await r.get(id))?.monthGuessFailedHash).toBeNull();
  });

  it("skips and reports one corrupt embedding instead of failing the read", async () => {
    const id = await oneFile();
    const r = t.repos.statementLibrary;
    await r.replaceChunks(id, "m", [ck(1, 0, [1, 0]), ck(1, 1, [0, 1]), ck(2, 2, [1, 1])]);
    const [bad] = await t.db.select<{ id: number }>(
      "SELECT id FROM statement_chunks WHERE ordinal = 1",
    );
    await t.db.execute("UPDATE statement_chunks SET embedding = '!!not-base64' WHERE id = ?", [
      bad.id,
    ]);
    const read = await r.readChunks({});
    expect(read.chunks.map((c) => c.ordinal)).toEqual([0, 2]);
    expect(read.skipped).toEqual([
      { chunkId: bad.id, fileId: id, reason: expect.stringContaining("base64") },
    ]);
    expect((await r.chunks({})).map((c) => c.ordinal)).toEqual([0, 2]);
  });

  it("reads only chunks matching the query words through the FTS index, best first", async () => {
    const id = await oneFile();
    const r = t.repos.statementLibrary;
    await r.replaceChunks(id, "m", [
      { page: 1, ordinal: 0, text: "monthly rent payment", embedding: new Float32Array([1, 0]) },
      { page: 1, ordinal: 1, text: "grocery store", embedding: new Float32Array([0, 1]) },
      { page: 2, ordinal: 2, text: "rent due rent late", embedding: new Float32Array([1, 1]) },
    ]);
    const hit = await r.readChunks({}, { query: '"rent"', limit: 10 });
    expect(hit.chunks.map((c) => c.ordinal).sort()).toEqual([0, 2]);
    expect((await r.readChunks({}, { query: '"rent"', limit: 1 })).chunks).toHaveLength(1);
    expect((await r.readChunks({ model: "other" }, { query: '"rent"', limit: 5 })).chunks).toEqual(
      [],
    );
    // A removed file leaves nothing behind in the index.
    await r.remove(id);
    expect((await r.readChunks({}, { query: '"rent"', limit: 10 })).chunks).toEqual([]);
  });
});

describe("add(): adoption, atomic undismiss and the conflict path", () => {
  it("an import registering a file an upload row already holds takes it over (no upload row without importId)", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const r = t.repos.statementLibrary;
    const base = {
      accountId: a,
      archivedPath: "/book/statements/Alder/2025/jan.ofx",
      sha256: sha("1"),
      originalName: "jan.ofx",
    };
    const up = await r.add({ ...base, source: "upload" });
    const imp = (
      await t.repos.statements.commitImport({
        account_id: a,
        format: "ofx",
        source_file: "jan.ofx",
        content_hash: "h-adopt",
        period_start: null,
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
      })
    ).import_id;
    const res = await r.add({ ...base, source: "import", importId: imp, periodMonth: "2025-01" });
    expect(res.deduplicated).toBe(true);
    expect(res.file).toMatchObject({
      id: up.file.id,
      source: "upload",
      importId: imp,
      periodMonth: "2025-01",
    });
    expect(await r.listAll()).toHaveLength(1);
  });

  it("undismiss and insert are one write: a failed insert leaves the file dismissed", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const real = t.repos.statementLibrary;
    await real.dismiss(a, sha("1"));
    const failing: Database = {
      ...t.db,
      execute: () => Promise.reject(new Error("disk full")),
      batch: (statements) =>
        statements.some((s) => s.sql.includes("INSERT INTO statement_files"))
          ? Promise.reject(new Error("disk full"))
          : t.db.batch(statements),
    };
    await expect(
      createStatementLibraryRepo(failing).add({
        accountId: a,
        archivedPath: "/b/x.pdf",
        sha256: sha("1"),
        originalName: "x.pdf",
        source: "upload",
      }),
    ).rejects.toThrow("disk full");
    expect([...(await real.listDismissed(a))]).toEqual([sha("1")]);
    expect(await real.listAll()).toEqual([]);
    // And the happy path clears the dismissal together with the insert.
    await real.add({
      accountId: a,
      archivedPath: "/b/x.pdf",
      sha256: sha("1"),
      originalName: "x.pdf",
      source: "upload",
    });
    expect((await real.listDismissed(a)).size).toBe(0);
    expect(await real.listAll()).toHaveLength(1);
  });

  it("a row that appears after the check is returned as a duplicate, not an error (ON CONFLICT DO NOTHING)", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const real = t.repos.statementLibrary;
    const input = {
      accountId: a,
      archivedPath: "/b/x.pdf",
      sha256: sha("1"),
      originalName: "x.pdf",
      source: "upload" as const,
    };
    let hideOnce = true;
    const racy: Database = {
      ...t.db,
      select: async (sql, params) => {
        if (hideOnce && sql.includes("FROM statement_files WHERE account_id = ? AND sha256 = ?")) {
          hideOnce = false;
          return [];
        }
        return t.db.select(sql, params);
      },
    };
    const first = await real.add(input);
    const second = await createStatementLibraryRepo(racy).add(input);
    expect(second).toMatchObject({ deduplicated: true });
    expect(second.file.id).toBe(first.file.id);
    expect(await real.listAll()).toHaveLength(1);
  });

  it("backfill counts a conflicting insert as skipped, not added", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const real = t.repos.statementLibrary;
    await real.add({
      accountId: a,
      archivedPath: "/b/x.ofx",
      sha256: sha("1"),
      originalName: "x.ofx",
      source: "upload",
    });
    await t.db.execute(
      `INSERT INTO statement_imports (account_id, format, source_file, content_hash, archived_path, archived_sha256)
       VALUES (?, 'ofx', 'x.ofx', 'h', '/b/x.ofx', ?)`,
      [a, sha("1")],
    );
    const racy: Database = {
      ...t.db,
      select: async (sql, params) =>
        sql.startsWith("SELECT account_id, sha256 FROM statement_files")
          ? []
          : t.db.select(sql, params),
    };
    expect(await createStatementLibraryRepo(racy).backfillFromImports()).toEqual({
      added: 0,
      skipped: 1,
    });
    expect(await real.listAll()).toHaveLength(1);
  });
});

describe("folder aliases", () => {
  it("remembers old folder names per account, once each", async () => {
    t = openTestDb();
    const a = await account("Alder");
    const b = await account("Birch");
    const r = t.repos.statementLibrary;
    expect(await r.listFolderAliases(a)).toEqual([]);
    await r.addFolderAlias(a, "Old Alder");
    await r.addFolderAlias(a, "Old Alder");
    await r.addFolderAlias(a, "Older Alder");
    await r.addFolderAlias(b, "Old Birch");
    expect(await r.listFolderAliases(a)).toEqual(["Old Alder", "Older Alder"]);
    expect(await r.listFolderAliases(b)).toEqual(["Old Birch"]);
  });
});
