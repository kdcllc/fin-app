import { describe, expect, it, vi } from "vitest";
import type { QuickbooksFileInput } from "../src/core";
import type { RawSheet, RawWorkbook } from "../src/core";
import { sniffImportFile } from "../src/import-sniff";

// The default readers call Tauri; every test injects its own readers instead.
vi.mock("../src/statement-file", () => ({
  readStatementFile: vi.fn(() => Promise.reject(new Error("default reader must not run"))),
}));
vi.mock("../src/quickbooks-files", () => ({
  readQuickbooksFile: vi.fn(() => Promise.reject(new Error("default reader must not run"))),
}));

// Every value here is invented (CLAUDE.md rule 6).
const bytesOf = (length: number): Uint8Array => Uint8Array.from({ length }, (_, i) => i % 251);

const JOURNAL_CSV = [
  "Date,Account,Debit,Credit",
  "01/02/2031,Sample Checking,12.34,",
  "01/02/2031,Sample Expense,,12.34",
].join("\n");

const ACCOUNT_LIST_CSV = ["Account,Type", "Sample Checking,Bank"].join("\n");

const IIF_TEXT = ["!ACCNT\tNAME\tACCNTTYPE", "ACCNT\tSample Checking\tBANK"].join("\n");

const BANK_CSV = ["Posted,Details,Amount", "2031-01-02,SAMPLE SHOP,-5.00"].join("\n");

function sheet(name: string, rows: string[][]): RawSheet {
  return {
    name,
    cells: rows.flatMap((cells, row) =>
      cells.map((text, col) => ({
        row,
        col,
        kind: "string" as const,
        text,
        isoDate: null,
        formula: null,
      })),
    ),
  };
}

function textInput(name: string, text: string): QuickbooksFileInput {
  return { name, kind: "text", text };
}

function readers(bytes: Uint8Array, quickbooks: QuickbooksFileInput) {
  return {
    readBytes: vi.fn(() => Promise.resolve(bytes)),
    readQuickbooks: vi.fn(() => Promise.resolve(quickbooks)),
  };
}

describe("sniffImportFile", () => {
  it("keeps only the first 64 bytes of a long file", async () => {
    const deps = readers(bytesOf(500), textInput("unused.csv", ""));
    const result = await sniffImportFile("/samples/sample-statement.pdf", deps);
    expect(result.name).toBe("/samples/sample-statement.pdf");
    expect(result.headBytes).toEqual(bytesOf(64));
    expect(result.headBytes?.length).toBe(64);
  });

  it("keeps a short file's bytes whole", async () => {
    const deps = readers(bytesOf(10), textInput("unused.csv", ""));
    const result = await sniffImportFile("/samples/sample-book.gnucash", deps);
    expect(result.headBytes).toEqual(bytesOf(10));
  });

  it.each(["sample-statement.pdf", "sample-statement.OFX", "sample-book.gnucash", "sample.xml"])(
    "does not call the QuickBooks reader for %s",
    async (name) => {
      const deps = readers(bytesOf(20), textInput(name, JOURNAL_CSV));
      const result = await sniffImportFile(`/samples/${name}`, deps);
      expect(deps.readBytes).toHaveBeenCalledWith(`/samples/${name}`);
      expect(deps.readQuickbooks).not.toHaveBeenCalled();
      expect(result.quickbooksDetected).toBeNull();
    },
  );

  it("finds a QuickBooks journal in a CSV", async () => {
    const deps = readers(bytesOf(20), textInput("sample-journal.csv", JOURNAL_CSV));
    const result = await sniffImportFile("/samples/sample-journal.csv", deps);
    expect(deps.readQuickbooks).toHaveBeenCalledWith("/samples/sample-journal.csv");
    expect(result.quickbooksDetected).toBe("journal");
  });

  it("finds a QuickBooks account list in an upper-case .CSV", async () => {
    const deps = readers(bytesOf(20), textInput("SAMPLE.CSV", ACCOUNT_LIST_CSV));
    const result = await sniffImportFile("/samples/SAMPLE.CSV", deps);
    expect(deps.readQuickbooks).toHaveBeenCalledTimes(1);
    expect(result.quickbooksDetected).toBe("account_list");
  });

  it("reports an IIF file as iif", async () => {
    const deps = readers(bytesOf(20), textInput("sample.iif", IIF_TEXT));
    const result = await sniffImportFile("/samples/sample.iif", deps);
    expect(deps.readQuickbooks).toHaveBeenCalledTimes(1);
    expect(result.quickbooksDetected).toBe("iif");
  });

  it("reports a bank-statement CSV as unrecognized", async () => {
    const deps = readers(bytesOf(20), textInput("sample-bank.csv", BANK_CSV));
    const result = await sniffImportFile("/samples/sample-bank.csv", deps);
    expect(result.quickbooksDetected).toBe("unrecognized");
  });

  it("finds a QuickBooks journal on the second sheet of a workbook", async () => {
    const workbook: RawWorkbook = {
      fileSha256: "sample-sha",
      sheets: [
        sheet("Sample Notes", [["Sample heading"], ["just some notes", "nothing more"]]),
        sheet("Sample Journal", [
          ["Date", "Account", "Debit", "Credit"],
          ["01/02/2031", "Sample Checking", "12.34", ""],
          ["01/02/2031", "Sample Expense", "", "12.34"],
        ]),
      ],
    };
    const input: QuickbooksFileInput = { name: "sample.xlsx", kind: "workbook", workbook };
    const deps = readers(bytesOf(20), input);
    const result = await sniffImportFile("/samples/sample.xlsx", deps);
    expect(deps.readQuickbooks).toHaveBeenCalledTimes(1);
    expect(result.quickbooksDetected).toBe("journal");
  });

  it("prefers journal over account list when a workbook has both", async () => {
    const workbook: RawWorkbook = {
      fileSha256: "sample-sha",
      sheets: [
        sheet("Sample Accounts", [
          ["Account", "Type"],
          ["Sample Checking", "Bank"],
        ]),
        sheet("Sample Journal", [
          ["Date", "Account", "Debit", "Credit"],
          ["01/02/2031", "Sample Checking", "12.34", ""],
          ["01/02/2031", "Sample Expense", "", "12.34"],
        ]),
      ],
    };
    const deps = readers(bytesOf(20), { name: "sample.xlsx", kind: "workbook", workbook });
    const result = await sniffImportFile("/samples/sample.xlsx", deps);
    expect(result.quickbooksDetected).toBe("journal");
  });

  it("returns nulls instead of throwing when both readers fail", async () => {
    const deps = {
      readBytes: vi.fn(() => Promise.reject(new Error("sample read failure"))),
      readQuickbooks: vi.fn(() => Promise.reject(new Error("sample read failure"))),
    };
    await expect(sniffImportFile("/samples/sample.csv", deps)).resolves.toEqual({
      name: "/samples/sample.csv",
      headBytes: null,
      quickbooksDetected: null,
      textHead: null,
    });
  });

  it("keeps the QuickBooks result when only the byte reader fails", async () => {
    const deps = {
      readBytes: vi.fn(() => Promise.reject(new Error("sample read failure"))),
      readQuickbooks: vi.fn(() => Promise.resolve(textInput("sample.csv", JOURNAL_CSV))),
    };
    const result = await sniffImportFile("/samples/sample.csv", deps);
    expect(result.headBytes).toBeNull();
    expect(result.quickbooksDetected).toBe("journal");
  });

  it("keeps the head bytes when only the QuickBooks reader fails", async () => {
    const deps = {
      readBytes: vi.fn(() => Promise.resolve(bytesOf(8))),
      readQuickbooks: vi.fn(() => Promise.reject(new Error("sample read failure"))),
    };
    const result = await sniffImportFile("/samples/sample.xlsx", deps);
    expect(result.headBytes).toEqual(bytesOf(8));
    expect(result.quickbooksDetected).toBeNull();
  });

  it("decodes the head of text files into textHead and leaves binary files null", async () => {
    const text = new TextEncoder().encode("<OFX><INVSTMTRS>sample</INVSTMTRS></OFX>");
    const read = (bytes: Uint8Array) => ({
      readBytes: vi.fn(() => Promise.resolve(bytes)),
      readQuickbooks: vi.fn(() => Promise.reject(new Error("unused"))),
    });
    const ofx = await sniffImportFile("/samples/sample.ofx", read(text));
    expect(ofx.textHead).toBe("<OFX><INVSTMTRS>sample</INVSTMTRS></OFX>");
    const csv = await sniffImportFile("/samples/sample.csv", read(text));
    expect(csv.textHead).toContain("INVSTMTRS");
    const sqlite = new TextEncoder().encode("SQLite format 3\0sample");
    expect((await sniffImportFile("/samples/sample.sqlite", read(sqlite))).textHead).toBeNull();
    expect((await sniffImportFile("/samples/sample.gnucash", read(sqlite))).textHead).toBeNull();
    const xml = new TextEncoder().encode("<?xml version='1.0'?><gnc-v2/>");
    expect((await sniffImportFile("/samples/sample.gnucash", read(xml))).textHead).toContain(
      "gnc-v2",
    );
    expect((await sniffImportFile("/samples/sample.pdf", read(text))).textHead).toBeNull();
  });

  it("keeps only the first 256 KB in textHead", async () => {
    const big = new TextEncoder().encode("a".repeat(300 * 1024));
    const deps = {
      readBytes: vi.fn(() => Promise.resolve(big)),
      readQuickbooks: vi.fn(() => Promise.reject(new Error("unused"))),
    };
    const result = await sniffImportFile("/samples/sample.ofx", deps);
    expect(result.textHead?.length).toBe(256 * 1024);
  });
});
