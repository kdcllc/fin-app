import { afterEach, describe, expect, it } from "vitest";
import {
  planStatementArchiveRenames,
  statementArchiveFileName,
  type ArchivedStatementRow,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const SHA = "a".repeat(64);

function row(over: Partial<ArchivedStatementRow> & { importId: number }): ArchivedStatementRow {
  return {
    archivedPath: `/book/statements/Chase/2026/orig${over.importId}.PDF`,
    archivedSha256: SHA,
    periodEnd: "2026-03-31",
    accountName: "Chase",
    ...over,
  };
}

describe("statementArchiveFileName", () => {
  it.each([
    ["Chase Checking/2026*", "2026-03-31", "x.PDF", "Chase Checking_2026_ 2026-03.pdf"],
    ["Chase", "2026-03-31T10:00:00", "stmt.Pdf", "Chase 2026-03.pdf"],
    ["Chase", "2026-03-31", "noext", "Chase 2026-03"],
    ["Co-op_Bank.v2", "2026-03-31", "a.pdf", "Co-op_Bank.v2 2026-03.pdf"],
    ["  ..  ", "2026-03-31", "a.csv", "Unassigned 2026-03.csv"],
    ["  Acct.. ", "2026-12-01", "a.OFX", "Acct 2026-12.ofx"],
    ["../../etc", "2026-01-15", "a.pdf", "_.._etc 2026-01.pdf"],
    ["Acct\u{1F600}", "2026-03-31", "a.pdf", "Acct_ 2026-03.pdf"],
  ])("formats %j %s %s", (label, end, orig, expected) => {
    expect(statementArchiveFileName(label, end, orig)).toBe(expected);
  });

  it("matches the Rust sanitize_component parity case (import_archive.rs:384, :39-55)", () => {
    const name = statementArchiveFileName("Chase Checking/2026*", "2026-03-31", "a.pdf");
    expect(name.startsWith("Chase Checking_2026_ ")).toBe(true);
  });

  it("keeps the original name for an invalid or missing period", () => {
    expect(statementArchiveFileName("Chase", "2026-02-30", "Orig.PDF")).toBe("Orig.PDF");
    expect(statementArchiveFileName("Chase", null, "Orig.PDF")).toBe("Orig.PDF");
    expect(statementArchiveFileName("Chase", "garbage", "Orig.PDF")).toBe("Orig.PDF");
    expect(statementArchiveFileName("Chase", "2026-13-01", "Orig.PDF")).toBe("Orig.PDF");
  });

  it("accepts the last day of a leap February", () => {
    expect(statementArchiveFileName("A", "2024-02-29", "a.pdf")).toBe("A 2024-02.pdf");
    expect(statementArchiveFileName("A", "2023-02-29", "a.pdf")).toBe("a.pdf");
  });
});

describe("planStatementArchiveRenames", () => {
  it("plans a rename for a differently named file", () => {
    expect(planStatementArchiveRenames([row({ importId: 3 })])).toEqual([
      {
        importId: 3,
        importIds: [3],
        from: "/book/statements/Chase/2026/orig3.PDF",
        toName: "Chase 2026-03.pdf",
      },
    ]);
  });

  it("skips already named files and their (n) variants", () => {
    const plain = row({ importId: 1, archivedPath: "/b/Chase 2026-03.pdf" });
    const suffixed = row({ importId: 2, archivedPath: "/b/Chase 2026-03 (2).pdf" });
    expect(planStatementArchiveRenames([plain, suffixed])).toEqual([]);
  });

  it("does not treat a different stem or extension case as already named", () => {
    const other = row({ importId: 1, archivedPath: "/b/Chase 2026-04 (2).pdf" });
    const ext = row({ importId: 2, archivedPath: "/b/Chase 2026-03 (2).PDF" });
    expect(planStatementArchiveRenames([other, ext]).map((r) => r.importId)).toEqual([1, 2]);
  });

  it("collapses rows sharing a path into one rename with the lowest id", () => {
    const path = "/b/shared.pdf";
    const plan = planStatementArchiveRenames([
      row({ importId: 9, archivedPath: path }),
      row({ importId: 4, archivedPath: path }),
    ]);
    expect(plan).toHaveLength(1);
    expect(plan[0].importId).toBe(4);
    expect([...plan[0].importIds].sort()).toEqual([4, 9]);
  });

  it("handles Windows paths", () => {
    const plan = planStatementArchiveRenames([
      row({ importId: 1, archivedPath: "C:\\book\\statements\\Chase\\2026\\x.pdf" }),
      row({ importId: 2, archivedPath: "C:\\book\\Chase 2026-03.pdf" }),
    ]);
    expect(plan.map((r) => [r.importId, r.toName])).toEqual([[1, "Chase 2026-03.pdf"]]);
  });

  it("skips rows without a valid period or archived path", () => {
    expect(
      planStatementArchiveRenames([
        row({ importId: 1, periodEnd: null }),
        row({ importId: 2, periodEnd: "2026-02-30" }),
        row({ importId: 3, archivedPath: "" }),
      ]),
    ).toEqual([]);
  });
});

describe("listArchivedStatementImports", () => {
  let t: TestDb;
  afterEach(() => t?.close?.());

  it("returns only archived imports joined to the account name, ordered by id", async () => {
    t = openTestDb();
    const root = await t.repos.ledger.getSystemAccount("root_asset");
    const acct = await t.repos.ledger.insertAccount({
      name: "Checking Z",
      type: "ASSET",
      subtype: "bank",
      parent_id: root!.id,
    });
    const base = {
      account_id: acct.id,
      format: "ofx" as const,
      source_file: "a.ofx",
      content_hash: "h1",
      period_start: "2026-03-01",
      period_end: "2026-03-31",
      ledger_balance: null,
      statement_key: null,
      csv_profile: null,
      payees_to_create: [],
      created: [],
      linked: [],
      ignored: [{ line_key: "k1" }],
      skipped_count: 0,
      unparsed_count: 0,
    };
    const a = await t.repos.statements.commitImport(base);
    const b = await t.repos.statements.commitImport({
      ...base,
      content_hash: "h2",
      ignored: [{ line_key: "k2" }],
    });
    await t.repos.statements.setArchive(a.import_id, {
      archived_path: "/book/statements/Checking Z/2026/a.ofx",
      archived_sha256: SHA,
    });
    const rows = await t.repos.statements.listArchivedStatementImports();
    expect(b.import_id).not.toBe(a.import_id);
    expect(rows).toEqual([
      {
        importId: a.import_id,
        archivedPath: "/book/statements/Checking Z/2026/a.ofx",
        archivedSha256: SHA,
        periodEnd: "2026-03-31",
        accountName: "Checking Z",
      },
    ]);
  });
});
