/**
 * Archive end to end through the REAL migration: a v17 book with existing
 * statement/import rows is upgraded by 0018, rows survive with NULL archive
 * columns, setArchive round-trips for both tables, and the pure helpers drive
 * the destination path segments.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { archiveAccountLabel, archiveYear } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const SHA_A = "a".repeat(64);
const SHA_B = "0123456789abcdef".repeat(4);

interface RawCol {
  name: string;
}

describe("import archive end to end (migration 0018)", () => {
  let t: TestDb;
  let statementId: number;
  let logId: number;

  beforeEach(async () => {
    t = openTestDb({ upToVersion: 17 });
    const root = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE system_role = 'root_asset'",
    );
    const account = (
      await t.db.execute(
        "INSERT INTO accounts (name, type, subtype, parent_id) VALUES ('Everyday Bank', 'ASSET', 'bank', ?)",
        [root[0].id],
      )
    ).lastInsertId;
    statementId = (
      await t.db.execute(
        "INSERT INTO statement_imports (account_id, format, source_file, content_hash, period_end, created_count) VALUES (?, 'ofx', 'march.ofx', 'hash-1', '2026-03-31', 7)",
        [account],
      )
    ).lastInsertId;
    logId = (
      await t.db.execute(
        "INSERT INTO import_log (source_file, content_hash, row_count) VALUES ('book.xlsx', 'hash-2', 42)",
      )
    ).lastInsertId;
  });
  afterEach(() => t.close());

  it("v17 has no archive columns; upgrading adds them on both tables", async () => {
    const cols = async (table: string) =>
      (await t.db.select<RawCol>(`PRAGMA table_info(${table})`)).map((c) => c.name);
    expect(await cols("statement_imports")).not.toContain("archived_path");
    expect(await cols("import_log")).not.toContain("archived_sha256");

    t.applyRemainingMigrations();

    for (const table of ["statement_imports", "import_log"]) {
      const names = await cols(table);
      expect(names).toContain("archived_path");
      expect(names).toContain("archived_sha256");
    }
  });

  it("keeps existing rows intact with null archive columns", async () => {
    t.applyRemainingMigrations();

    const [stmt] = await t.repos.statements.listImports();
    expect(stmt).toMatchObject({
      id: statementId,
      source_file: "march.ofx",
      period_end: "2026-03-31",
      created_count: 7,
      archived_path: null,
      archived_sha256: null,
    });
    const raw = await t.db.select<{ content_hash: string }>(
      "SELECT content_hash FROM statement_imports WHERE id = ?",
      [statementId],
    );
    expect(raw[0].content_hash).toBe("hash-1");
    const [log] = await t.repos.importLog.list();
    expect(log).toMatchObject({
      id: logId,
      source_file: "book.xlsx",
      content_hash: "hash-2",
      row_count: 42,
      archived_path: null,
      archived_sha256: null,
    });
  });

  it("setArchive round-trips for statement imports and the import log independently", async () => {
    t.applyRemainingMigrations();

    await t.repos.statements.setArchive(statementId, {
      archived_path: "statements/2026/Everyday Bank/march.ofx",
      archived_sha256: SHA_A,
    });
    // the other table is untouched until its own setArchive runs
    expect((await t.repos.importLog.list())[0].archived_path).toBeNull();

    await t.repos.importLog.setArchive(logId, {
      archived_path: "statements/2026/Unassigned/book.xlsx",
      archived_sha256: SHA_B,
    });

    const [stmt] = await t.repos.statements.listImports();
    expect(stmt.archived_path).toBe("statements/2026/Everyday Bank/march.ofx");
    expect(stmt.archived_sha256).toBe(SHA_A);
    expect(stmt.source_file).toBe("march.ofx");
    const [log] = await t.repos.importLog.list();
    expect(log.archived_path).toBe("statements/2026/Unassigned/book.xlsx");
    expect(log.archived_sha256).toBe(SHA_B);
    expect(log.row_count).toBe(42);
  });

  it("archiveYear and archiveAccountLabel build the expected destination segments", async () => {
    t.applyRemainingMigrations();
    const [stmt] = await t.repos.statements.listImports();
    const now = new Date(2031, 0, 5);

    const year = archiveYear(stmt.period_end, stmt.imported_at, now);
    const label = archiveAccountLabel("  Everyday Bank ");
    expect(`statements/${year}/${label}/${stmt.source_file}`).toBe(
      "statements/2026/Everyday Bank/march.ofx",
    );

    // no period end: the import timestamp's year wins; no account: Unassigned
    const noPeriod = archiveYear(null, stmt.imported_at, now);
    expect(noPeriod).toBe(Number(stmt.imported_at.slice(0, 4)));
    expect(`statements/${archiveYear(null, null, now)}/${archiveAccountLabel(null)}/x.xlsx`).toBe(
      "statements/2031/Unassigned/x.xlsx",
    );
  });
});
