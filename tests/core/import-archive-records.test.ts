import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ImportRecordNotFoundError,
  ValidationError,
  archiveAccountLabel,
  archiveYear,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const SHA = "a".repeat(64);

describe("import archive records", () => {
  let t: TestDb;
  beforeEach(() => (t = openTestDb()));
  afterEach(() => t.close());

  async function seedImport(): Promise<number> {
    const account = (
      await t.db.execute(
        "INSERT INTO accounts (name, type, subtype, parent_id) VALUES ('Bank', 'ASSET', 'bank', (SELECT id FROM accounts WHERE system_role = 'root_asset'))",
      )
    ).lastInsertId;
    return (
      await t.db.execute(
        "INSERT INTO statement_imports (account_id, format, source_file, content_hash, period_end) VALUES (?, 'ofx', 'a.ofx', 'h', '2026-03-31')",
        [account],
      )
    ).lastInsertId;
  }

  describe("StatementsRepo.setArchive", () => {
    it("starts null and round-trips through listImports", async () => {
      const id = await seedImport();
      const [before] = await t.repos.statements.listImports();
      expect(before.archived_path).toBeNull();
      expect(before.archived_sha256).toBeNull();

      await t.repos.statements.setArchive(id, {
        archived_path: "statements/2026/Bank/a.ofx",
        archived_sha256: SHA,
      });
      const [after] = await t.repos.statements.listImports();
      expect(after.archived_path).toBe("statements/2026/Bank/a.ofx");
      expect(after.archived_sha256).toBe(SHA);
    });

    it("updates only the targeted row", async () => {
      const id = await seedImport();
      const other = await seedImport();
      await t.repos.statements.setArchive(id, { archived_path: "p", archived_sha256: SHA });
      const rows = await t.repos.statements.listImports();
      expect(rows.find((r) => r.id === other)?.archived_path).toBeNull();
      expect(rows.find((r) => r.id === id)?.archived_path).toBe("p");
    });

    it("throws not-found for an unknown id", async () => {
      await expect(
        t.repos.statements.setArchive(999, { archived_path: "p", archived_sha256: SHA }),
      ).rejects.toBeInstanceOf(ImportRecordNotFoundError);
    });

    it("rejects an empty path and malformed sha256", async () => {
      const id = await seedImport();
      const bad = [
        { archived_path: "", archived_sha256: SHA },
        { archived_path: "   ", archived_sha256: SHA },
        { archived_path: "p", archived_sha256: "a".repeat(63) },
        { archived_path: "p", archived_sha256: "a".repeat(65) },
        { archived_path: "p", archived_sha256: "A".repeat(64) },
        { archived_path: "p", archived_sha256: "g".repeat(64) },
      ];
      for (const archive of bad) {
        await expect(t.repos.statements.setArchive(id, archive)).rejects.toBeInstanceOf(
          ValidationError,
        );
      }
      const [row] = await t.repos.statements.listImports();
      expect(row.archived_path).toBeNull();
    });
  });

  describe("ImportLogRepo.setArchive", () => {
    it("starts null and round-trips through list", async () => {
      const entry = await t.repos.importLog.append({
        source_file: "x.xlsx",
        content_hash: "h",
        row_count: 1,
      });
      expect(entry.archived_path).toBeNull();
      expect(entry.archived_sha256).toBeNull();

      await t.repos.importLog.setArchive(entry.id, {
        archived_path: "p/x.xlsx",
        archived_sha256: SHA,
      });
      const [after] = await t.repos.importLog.list();
      expect(after).toEqual({ ...entry, archived_path: "p/x.xlsx", archived_sha256: SHA });
      expect(await t.repos.importLog.findLatestByContentHash("h")).toEqual(after);
    });

    it("throws not-found and validation errors", async () => {
      await expect(
        t.repos.importLog.setArchive(42, { archived_path: "p", archived_sha256: SHA }),
      ).rejects.toBeInstanceOf(ImportRecordNotFoundError);
      const entry = await t.repos.importLog.append({
        source_file: "x.xlsx",
        content_hash: "h",
        row_count: 1,
      });
      await expect(
        t.repos.importLog.setArchive(entry.id, { archived_path: "", archived_sha256: SHA }),
      ).rejects.toBeInstanceOf(ValidationError);
      await expect(
        t.repos.importLog.setArchive(entry.id, { archived_path: "p", archived_sha256: "xyz" }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect((await t.repos.importLog.list())[0].archived_path).toBeNull();
    });
  });

  describe("archiveYear", () => {
    const now = new Date(2030, 5, 15);
    it("uses the period end year when valid", () => {
      expect(archiveYear("2026-03-31", "2025-01-01 00:00:00", now)).toBe(2026);
    });
    it("falls back to importedAt when the period end is invalid or missing", () => {
      expect(archiveYear("not-a-date", "2025-07-04 10:00:00", now)).toBe(2025);
      expect(archiveYear("2026-02-30", "2025-07-04 10:00:00", now)).toBe(2025);
      expect(archiveYear(null, "2024-12-31 23:59:59", now)).toBe(2024);
    });
    it("falls back to now when both are unusable", () => {
      expect(archiveYear(null, null, now)).toBe(2030);
      expect(archiveYear("bad", "worse", now)).toBe(2030);
    });
    it("uses now's local calendar year at the year boundary, not UTC's", () => {
      expect(archiveYear(null, null, new Date(2030, 11, 31, 23, 59, 59))).toBe(2030);
      expect(archiveYear(null, null, new Date(2031, 0, 1, 0, 0, 1))).toBe(2031);
    });
    it("anchors the date at the start and accepts only a time part after it", () => {
      expect(archiveYear("x2026-03-31", null, now)).toBe(2030);
      expect(archiveYear(" 2026-03-31 ", null, now)).toBe(2026);
      expect(archiveYear("2026-03-31T12:00:00Z", null, now)).toBe(2026);
      expect(archiveYear("2026-03-31garbage", null, now)).toBe(2030);
      expect(archiveYear("2026-03-311", null, now)).toBe(2030);
      expect(archiveYear(null, "2025-07-04junk", now)).toBe(2030);
    });
  });

  describe("archiveAccountLabel", () => {
    it("trims the name or returns Unassigned", () => {
      expect(archiveAccountLabel("  Checking ")).toBe("Checking");
      expect(archiveAccountLabel(null)).toBe("Unassigned");
      expect(archiveAccountLabel("   ")).toBe("Unassigned");
      expect(archiveAccountLabel("")).toBe("Unassigned");
    });
  });
});
