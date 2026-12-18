import { describe, expect, it } from "vitest";
import {
  detectImportBatch,
  detectImportKind,
  IMPORT_KIND_LABELS,
  IMPORT_PICKER_EXTENSIONS,
  type ImportFileSniff,
} from "../../src/core/import-detect";

// Every value here is invented (CLAUDE.md rule 6).
const ascii = (text: string): Uint8Array => new TextEncoder().encode(text);
const SQLITE_HEAD = ascii("SQLite format 3\0\u0010\u0000\u0001\u0001");
const GZIP_HEAD = Uint8Array.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00]);
const XML_HEAD = ascii('<?xml version="1.0" encoding="utf-8" ?>\n<gnc-v2>');

function sniff(
  name: string,
  quickbooksDetected: ImportFileSniff["quickbooksDetected"] = null,
  headBytes: Uint8Array | null = ascii("sample-bytes"),
): ImportFileSniff {
  return { name, headBytes, quickbooksDetected };
}

const UNSUPPORTED_TAIL =
  "Choose a bank statement (PDF, OFX, QFX, CSV), an Excel workbook, QuickBooks exports or a GnuCash book.";

describe("import-detect constants", () => {
  it("lists every picker extension in lower case without dots", () => {
    expect([...IMPORT_PICKER_EXTENSIONS]).toEqual([
      "pdf",
      "ofx",
      "qfx",
      "csv",
      "xlsx",
      "iif",
      "gnucash",
      "sqlite",
      "db",
      "sql",
      "xml",
    ]);
  });

  it("names every kind in plain English", () => {
    expect(IMPORT_KIND_LABELS).toEqual({
      statement: "Bank statement",
      bills_workbook: "Excel bills workbook",
      quickbooks: "QuickBooks export",
      gnucash_book: "GnuCash book",
    });
  });
});

describe("detectImportKind", () => {
  it.each([
    ["sample-statement.pdf", "PDF"],
    ["sample-statement.ofx", "OFX"],
    ["sample-statement.qfx", "QFX"],
  ])("detects %s as a statement (%s) with no alternatives", (name, formatLabel) => {
    expect(detectImportKind(sniff(name))).toEqual({
      kind: "statement",
      alternatives: [],
      formatLabel,
      reason: null,
    });
  });

  it("detects an IIF file as a QuickBooks export with no alternatives", () => {
    expect(detectImportKind(sniff("sample-export.iif", "iif"))).toEqual({
      kind: "quickbooks",
      alternatives: [],
      formatLabel: "IIF",
      reason: null,
    });
  });

  it.each(["account_list", "journal"] as const)(
    "detects a CSV that QuickBooks reads as %s as a QuickBooks export",
    (detected) => {
      expect(detectImportKind(sniff("sample-report.csv", detected))).toEqual({
        kind: "quickbooks",
        alternatives: ["statement"],
        formatLabel: "CSV",
        reason: null,
      });
    },
  );

  it.each(["unrecognized", "iif", null] as const)(
    "detects a CSV with QuickBooks result %s as a bank statement",
    (detected) => {
      expect(detectImportKind(sniff("sample-bank.csv", detected))).toEqual({
        kind: "statement",
        alternatives: ["quickbooks"],
        formatLabel: "CSV",
        reason: null,
      });
    },
  );

  it.each(["account_list", "journal"] as const)(
    "detects an xlsx that QuickBooks reads as %s as a QuickBooks export",
    (detected) => {
      expect(detectImportKind(sniff("sample-report.xlsx", detected))).toEqual({
        kind: "quickbooks",
        alternatives: ["bills_workbook"],
        formatLabel: "Excel workbook",
        reason: null,
      });
    },
  );

  it.each(["unrecognized", null] as const)(
    "detects an xlsx with QuickBooks result %s as a bills workbook",
    (detected) => {
      expect(detectImportKind(sniff("sample-bills.xlsx", detected))).toEqual({
        kind: "bills_workbook",
        alternatives: ["quickbooks"],
        formatLabel: "Excel workbook",
        reason: null,
      });
    },
  );

  it.each(["gnucash", "sqlite", "db", "sql", "xml"])(
    "detects a .%s file with a SQLite header as a GnuCash book (SQLite)",
    (ext) => {
      expect(detectImportKind(sniff(`sample-book.${ext}`, null, SQLITE_HEAD))).toEqual({
        kind: "gnucash_book",
        alternatives: [],
        formatLabel: "GnuCash book (SQLite)",
        reason: null,
      });
    },
  );

  it("detects a gzip header as a GnuCash book (XML)", () => {
    expect(detectImportKind(sniff("sample-book.gnucash", null, GZIP_HEAD))).toMatchObject({
      kind: "gnucash_book",
      formatLabel: "GnuCash book (XML)",
    });
  });

  it("detects an <?xml header as a GnuCash book (XML)", () => {
    expect(detectImportKind(sniff("sample-book.xml", null, XML_HEAD))).toMatchObject({
      kind: "gnucash_book",
      formatLabel: "GnuCash book (XML)",
    });
  });

  it("needs the full SQLite magic, including the trailing NUL", () => {
    const almost = ascii("SQLite format 3 and more text");
    expect(detectImportKind(sniff("sample-book.db", null, almost)).formatLabel).toBe(
      "GnuCash book",
    );
  });

  it("keeps a GnuCash book with unreadable or unknown header bytes as a plain GnuCash book", () => {
    for (const head of [null, ascii("PK\u0003\u0004 not a book"), new Uint8Array(0)]) {
      expect(detectImportKind(sniff("sample-book.gnucash", null, head))).toEqual({
        kind: "gnucash_book",
        alternatives: [],
        formatLabel: "GnuCash book",
        reason: null,
      });
    }
  });

  it("reads upper- and mixed-case extensions the same way", () => {
    expect(detectImportKind(sniff("SAMPLE.PDF")).kind).toBe("statement");
    expect(detectImportKind(sniff("Sample.Xlsx", "journal")).kind).toBe("quickbooks");
    expect(detectImportKind(sniff("SAMPLE.GNUCASH", null, SQLITE_HEAD)).formatLabel).toBe(
      "GnuCash book (SQLite)",
    );
  });

  it("uses the base name of a full path", () => {
    expect(detectImportKind(sniff("/tmp/sample.folder.v2/sample-statement.ofx")).kind).toBe(
      "statement",
    );
    expect(detectImportKind(sniff("C:\\samples\\sample-export.IIF", "iif")).kind).toBe(
      "quickbooks",
    );
  });

  it("refuses an unknown extension with one plain sentence", () => {
    expect(detectImportKind(sniff("sample-notes.TXT"))).toEqual({
      kind: null,
      alternatives: [],
      formatLabel: "TXT",
      reason: `fin-app can't import .txt files. ${UNSUPPORTED_TAIL}`,
    });
  });

  it("refuses a file with no extension", () => {
    const detection = detectImportKind(sniff("sample-no-extension"));
    expect(detection.kind).toBeNull();
    expect(detection.alternatives).toEqual([]);
    expect(detection.reason).toBe(
      `fin-app can't import files with no extension. ${UNSUPPORTED_TAIL}`,
    );
  });

  it("never lists the detected kind among its alternatives", () => {
    const names = [
      "a.pdf",
      "a.ofx",
      "a.qfx",
      "a.iif",
      "a.csv",
      "a.xlsx",
      "a.gnucash",
      "a.sqlite",
      "a.db",
      "a.sql",
      "a.xml",
      "a.txt",
    ];
    for (const name of names) {
      for (const detected of ["journal", "unrecognized", null] as const) {
        const d = detectImportKind(sniff(name, detected));
        if (d.kind !== null) expect(d.alternatives).not.toContain(d.kind);
      }
    }
  });
});

describe("detectImportBatch", () => {
  const MIXED = "Choose one file at a time. Only QuickBooks exports can be picked together.";

  it("asks for a file when none was chosen", () => {
    const batch = detectImportBatch([]);
    expect(batch.kind).toBeNull();
    expect(batch.files).toEqual([]);
    expect(batch.problem).toEqual(expect.any(String));
    expect(batch.problem).not.toBe("");
  });

  it("returns the one file's detection for a single file", () => {
    const batch = detectImportBatch([sniff("sample-statement.pdf")]);
    expect(batch).toEqual({
      kind: "statement",
      files: [{ kind: "statement", alternatives: [], formatLabel: "PDF", reason: null }],
      problem: null,
    });
  });

  it("passes a single unsupported file's reason on as the problem", () => {
    const batch = detectImportBatch([sniff("sample-notes.txt")]);
    expect(batch.kind).toBeNull();
    expect(batch.problem).toBe(`fin-app can't import .txt files. ${UNSUPPORTED_TAIL}`);
  });

  it("reads an IIF file and a QuickBooks journal CSV together as QuickBooks exports", () => {
    const batch = detectImportBatch([
      sniff("sample-accounts.iif", "iif"),
      sniff("sample-journal.csv", "journal"),
    ]);
    expect(batch.kind).toBe("quickbooks");
    expect(batch.problem).toBeNull();
    expect(batch.files.map((f) => f.kind)).toEqual(["quickbooks", "quickbooks"]);
  });

  it("accepts files that only list QuickBooks as an alternative", () => {
    const batch = detectImportBatch([
      sniff("sample-accounts.iif", "iif"),
      sniff("sample-unread.csv", "unrecognized"),
    ]);
    expect(batch.files[1].kind).toBe("statement");
    expect(batch.files[1].alternatives).toContain("quickbooks");
    expect(batch.kind).toBe("quickbooks");
    expect(batch.problem).toBeNull();
  });

  it("refuses a bank statement PDF picked with an IIF file", () => {
    const batch = detectImportBatch([
      sniff("sample-statement.pdf"),
      sniff("sample-accounts.iif", "iif"),
    ]);
    expect(batch.kind).toBeNull();
    expect(batch.problem).toBe(MIXED);
    expect(batch.files).toHaveLength(2);
  });

  it("refuses two PDFs", () => {
    const batch = detectImportBatch([sniff("sample-one.pdf"), sniff("sample-two.pdf")]);
    expect(batch.kind).toBeNull();
    expect(batch.problem).toBe(MIXED);
  });
});
