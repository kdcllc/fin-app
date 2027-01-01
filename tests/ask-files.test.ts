import { beforeEach, describe, expect, it, vi } from "vitest";

const openMock = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: (o: unknown) => openMock(o) }));

import {
  ASK_MAX_FILES,
  askFileName,
  pickAskFiles,
  readAskFile,
  type AskFileDeps,
} from "../src/ask-files";
import { cleanAttachmentName } from "../src/core/ask-attachments";
import type { PdfTextDocument, PdfTextPage, RawCell, RawWorkbook } from "../src/core";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function cell(
  row: number,
  col: number,
  kind: RawCell["kind"],
  text: string,
  iso?: string,
): RawCell {
  return { row, col, kind, text, isoDate: iso ?? null, formula: null };
}

function page(index: number, ...lines: string[]): PdfTextPage {
  return {
    index,
    width: 600,
    height: 800,
    runs: lines.flatMap((l, i) =>
      l.split("|").map((t, j) => ({
        text: t,
        x: 10 + j * 100,
        y: 20 + i * 15,
        width: 50,
        height: 10,
        font_size: 10,
      })),
    ),
  };
}

function pdfDoc(pages: PdfTextPage[], text = true, count = pages.length): PdfTextDocument {
  return { page_count: count, pages, has_text_layer: text, sha256: "00" };
}

interface Over {
  bytes?: Uint8Array | string;
  doc?: PdfTextDocument | string;
  ocrPages?: (i: number) => PdfTextPage;
  wb?: RawWorkbook | unknown;
  ocr?: boolean;
}

function deps(o: Over = {}): AskFileDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    readBytes: async () => {
      calls.push("bytes");
      if (typeof o.bytes === "string") throw o.bytes;
      return o.bytes ?? enc("a,b\n1,2\n");
    },
    readWorkbook: async () => {
      calls.push("wb");
      if (o.wb && !("sheets" in (o.wb as object))) throw o.wb;
      return (o.wb as RawWorkbook) ?? { fileSha256: "x", sheets: [] };
    },
    pdf: {
      extractText: async () => {
        calls.push("extract");
        if (typeof o.doc === "string") throw o.doc;
        return o.doc ?? pdfDoc([page(0, "Hello")]);
      },
      renderPage: async (_p, i) => {
        calls.push(`render${i}`);
        return Uint8Array.from([1, 2, 3]);
      },
      ocrPage: async (_p, i) => {
        calls.push(`ocr${i}`);
        return o.ocrPages ? o.ocrPages(i) : page(i, `Scanned ${i}`);
      },
      ocrStatus: async () => ({ installed: o.ocr ?? false, dir: "", models: [] }),
    },
  };
}

const V = { visionAvailable: false };

function read(path: string, opts: { visionAvailable: boolean }, d: AskFileDeps) {
  return readAskFile(path, { ...opts, deps: d });
}

beforeEach(() => openMock.mockReset());

describe("pickAskFiles", () => {
  it("opens a multiple-choice dialog with the allowed types and returns paths", async () => {
    openMock.mockResolvedValue(["/x/a.pdf", "/x/b.csv"]);
    expect(await pickAskFiles()).toEqual(["/x/a.pdf", "/x/b.csv"]);
    const opts = openMock.mock.calls[0][0] as {
      multiple: boolean;
      filters: { extensions: string[] }[];
    };
    expect(opts.multiple).toBe(true);
    expect(opts.filters[0].extensions).toEqual([
      "pdf",
      "csv",
      "xlsx",
      "ofx",
      "qfx",
      "txt",
      "md",
      "png",
      "jpg",
      "jpeg",
      "webp",
    ]);
  });
  it("returns an empty list on cancel", async () => {
    openMock.mockResolvedValue(null);
    expect(await pickAskFiles()).toEqual([]);
  });
  it("wraps a single string", async () => {
    openMock.mockResolvedValue("/x/a.txt");
    expect(await pickAskFiles()).toEqual(["/x/a.txt"]);
  });
});

describe("readAskFile text", () => {
  it("decodes text files and names them without the path", async () => {
    const r = await read("/home/zed/notes/plan.md", V, deps({ bytes: enc("# Plan\nok") }));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.attachment.name).toBe("plan.md");
      expect(r.attachment.kind).toBe("text");
      expect(r.attachment.text).toBe("# Plan\nok");
      expect(r.attachment.images).toEqual([]);
      expect(r.attachment.note).toBeNull();
    }
  });
  it("decodes UTF-16 and windows-1252 like statements", async () => {
    const u16 = Uint8Array.from([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00]);
    const a = await read("C:\\t\\a.csv", V, deps({ bytes: u16 }));
    expect(a.ok && a.attachment.text).toBe("AB");
    const w = await read("a.txt", V, deps({ bytes: Uint8Array.from([0x63, 0x61, 0x66, 0xe9]) }));
    expect(w.ok && w.attachment.text).toBe("café");
  });
  it("accepts csv, ofx, qfx, txt and md extensions case-insensitively", async () => {
    for (const n of ["a.CSV", "a.ofx", "a.QFX", "a.txt", "a.md"]) {
      expect((await read(`/p/${n}`, V, deps())).ok).toBe(true);
    }
  });
});

describe("readAskFile limits and errors", () => {
  it("exports the file cap", () => expect(ASK_MAX_FILES).toBe(5));
  it("refuses an unsupported type before reading", async () => {
    const d = deps();
    const r = await read("/p/secret.docx", V, d);
    expect(r).toEqual({
      ok: false,
      name: "secret.docx",
      message: expect.stringContaining("secret.docx"),
    });
    expect(d.calls).toEqual([]);
    expect(await read("/p/noext", V, d)).toMatchObject({ ok: false });
  });
  it("refuses an empty file", async () => {
    const r = await read("/p/a.csv", V, deps({ bytes: new Uint8Array(0) }));
    expect(r).toMatchObject({ ok: false, name: "a.csv" });
    expect(!r.ok && r.message).toContain("empty");
  });
  it("refuses a file at 10 MB + 1 but not at 10 MB", async () => {
    const ten = 10 * 1024 * 1024;
    const over = await read("/p/a.txt", V, deps({ bytes: new Uint8Array(ten + 1).fill(97) }));
    expect(!over.ok && over.message).toContain("too large");
    const at = await read("/p/a.txt", V, deps({ bytes: new Uint8Array(ten).fill(97) }));
    expect(at.ok).toBe(true);
  });
  it("maps Rust errors to short messages with the file name and no path", async () => {
    const cases: [string, string][] = [
      ["statement file not found: /secret/dir/a.csv", "not found"],
      ["statement file is too large: 99 bytes (limit 10)", "too large"],
      ["statement file is empty: /secret/dir/a.csv", "empty"],
      ["cannot read statement file: boom /secret/dir", "could not be read"],
    ];
    for (const [raw, want] of cases) {
      const r = await read("/secret/dir/a.csv", V, deps({ bytes: raw }));
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.message).toContain("a.csv");
        expect(r.message).toContain(want);
        expect(r.message).not.toContain("/secret");
        expect(r.message.toLowerCase()).not.toContain("statement file");
      }
    }
  });
  it("never throws, even for a non-Error rejection", async () => {
    const d = deps();
    d.readBytes = () => Promise.reject("weird");
    const r = await read("/p/a.csv", V, d);
    expect(r.ok).toBe(false);
  });
});

describe("readAskFile excel", () => {
  it("reads a workbook whose only sheet is Sheet1", async () => {
    const wb: RawWorkbook = {
      fileSha256: "x",
      sheets: [
        {
          name: "Sheet1",
          cells: [
            cell(0, 0, "string", "Item"),
            cell(0, 1, "string", "Due"),
            cell(0, 2, "string", "Amt"),
            cell(1, 0, "string", "Rent"),
            cell(1, 1, "date", "45000", "2031-04-09"),
            cell(1, 2, "number", "12.50"),
          ],
        },
      ],
    };
    const r = await read("/p/book.xlsx", V, deps({ wb }));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.attachment.text).toContain("Sheet1");
      expect(r.attachment.text).toContain("Item\tDue\tAmt\nRent\t2031-04-09\t12.50");
      expect(r.attachment.text).not.toContain("45000");
    }
  });
  it("includes every sheet, pads gaps and skips empty rows", async () => {
    const wb: RawWorkbook = {
      fileSha256: "x",
      sheets: [
        { name: "One", cells: [cell(2, 1, "string", "a"), cell(2, 3, "bool", "TRUE")] },
        { name: "Two", cells: [cell(0, 0, "string", "tab\there")] },
      ],
    };
    const r = await read("/p/b.xlsx", V, deps({ wb }));
    const t = r.ok ? (r.attachment.text ?? "") : "";
    expect(t).toContain("One");
    expect(t).toContain("Two");
    expect(t).toContain("\ta\t\tTRUE");
    expect(t).toContain("tab here");
    expect(t.indexOf("One")).toBeLessThan(t.indexOf("Two"));
  });
  it("refuses a workbook with no cells", async () => {
    const r = await read(
      "/p/b.xlsx",
      V,
      deps({ wb: { fileSha256: "x", sheets: [{ name: "S", cells: [] }] } }),
    );
    expect(!r.ok && r.message).toContain("empty");
  });
  it("maps reader errors without the path", async () => {
    const r = await read(
      "/s/b.xlsx",
      V,
      deps({ wb: { kind: "open_failed", path: "/s/b.xlsx", message: "zip" } }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toContain("b.xlsx");
      expect(r.message).not.toContain("/s/");
    }
    const m = await read("/s/b.xlsx", V, deps({ wb: { kind: "missing_file", path: "/s/b.xlsx" } }));
    expect(!m.ok && m.message).toContain("not found");
  });
});

describe("readAskFile pdf", () => {
  it("uses the text layer page by page, runs ordered by line", async () => {
    const doc = pdfDoc([page(0, "Date|Memo|Amt", "05/01|Coffee|3.25"), page(1, "Total|3.25")]);
    const d = deps({ doc });
    const r = await read("/p/s.pdf", V, d);
    expect(r.ok).toBe(true);
    if (r.ok) {
      const t = r.attachment.text ?? "";
      expect(t).toContain("Date Memo Amt\n05/01 Coffee 3.25");
      expect(t.indexOf("Page 1")).toBeLessThan(t.indexOf("Total 3.25"));
      expect(t).toContain("Page 2");
      expect(r.attachment.note).toBeNull();
    }
    expect(d.calls).toEqual(["extract"]);
  });
  it("OCRs up to 10 pages when installed and says so when cut", async () => {
    const d = deps({ doc: pdfDoc([], false, 12), ocr: true });
    const r = await read("/p/s.pdf", V, d);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.attachment.text).toContain("Scanned 9");
      expect(r.attachment.text).not.toContain("Scanned 10");
      expect(r.attachment.note).toContain("10 of 12");
    }
    expect(d.calls.filter((c) => c.startsWith("ocr"))).toHaveLength(10);
  });
  it("OCR of exactly 10 pages has no note", async () => {
    const r = await read("/p/s.pdf", V, deps({ doc: pdfDoc([], false, 10), ocr: true }));
    expect(r.ok && r.attachment.note).toBeNull();
  });
  it("falls back to up to 3 page images when vision is available", async () => {
    const d = deps({ doc: pdfDoc([], false, 5), ocr: false });
    const r = await read("/p/s.pdf", { visionAvailable: true }, d);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.attachment.kind).toBe("image");
      expect(r.attachment.images).toEqual(["AQID", "AQID", "AQID"]);
      expect(r.attachment.note).toContain("3 of 5");
    }
  });
  it("tells the user what to install when nothing can read a scan", async () => {
    const r = await read("/p/s.pdf", V, deps({ doc: pdfDoc([], false, 2), ocr: false }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toContain("s.pdf");
      expect(r.message).toContain("OCR");
      expect(r.message).toContain("Settings");
      expect(r.message).toContain("images");
    }
  });
  it("maps password, size and not-found errors", async () => {
    const pw = await read(
      "/q/s.pdf",
      V,
      deps({
        doc: "This PDF is password-protected; remove the password and try again.",
      }),
    );
    expect(!pw.ok && pw.message).toContain("password");
    const big = await read("/q/s.pdf", V, deps({ doc: "PDF is too large: 9 bytes (limit 1)" }));
    expect(!big.ok && big.message).toContain("25 MB");
    const nf = await read("/q/s.pdf", V, deps({ doc: "PDF file not found: /q/s.pdf" }));
    expect(!nf.ok && nf.message).toContain("not found");
    expect(!nf.ok && nf.message).not.toContain("/q/");
  });
});

describe("readAskFile images", () => {
  it("becomes base64 when vision is available, any of png/jpg/jpeg", async () => {
    for (const n of ["a.png", "a.JPG", "a.jpeg"]) {
      const r = await read(
        `/p/${n}`,
        { visionAvailable: true },
        deps({ bytes: Uint8Array.from([1, 2, 3]) }),
      );
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.attachment.kind).toBe("image");
        expect(r.attachment.images).toEqual(["AQID"]);
        expect(r.attachment.text).toBeNull();
      }
    }
  });
  it("refuses a WebP by extension or by content, with the way out", async () => {
    const webp = Uint8Array.from([
      ...[0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4],
      ...[0x57, 0x45, 0x42, 0x50, 9, 9],
    ]);
    for (const [n, bytes] of [
      ["a.webp", Uint8Array.from([1, 2, 3])],
      ["b.png", webp],
    ] as const) {
      const r = await read(`/p/${n}`, { visionAvailable: true }, deps({ bytes }));
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.message).toContain("WebP");
        expect(r.message).toContain("PNG or JPEG");
        expect(r.message).not.toContain("/p/");
      }
    }
  });
  it("is refused without vision, naming the fix, before reading", async () => {
    const d = deps();
    const r = await read("/p/a.png", V, d);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toContain("a.png");
      expect(r.message).toContain("reads images");
    }
    expect(d.calls).toEqual([]);
  });
  it("encodes large images without overflowing the stack", async () => {
    const big = new Uint8Array(300_000).fill(65);
    const r = await read("/p/a.png", { visionAvailable: true }, deps({ bytes: big }));
    expect(r.ok && r.attachment.images[0].length).toBe(400_000);
  });
});

describe("fix cycle 1", () => {
  const mb10 = 10 * 1024 * 1024;
  const msg = async (path: string, d: ReturnType<typeof deps>, vision = false) => {
    const r = await read(path, { visionAvailable: vision }, d);
    return r.ok ? "OK" : r.message;
  };

  it("takes the extension from the uncut name", async () => {
    const long = `${"x".repeat(130)}.pdf`;
    const r = await read(`/p/${long}`, V, deps());
    expect(r.ok).toBe(true);
    expect(r.ok && r.attachment.name).toHaveLength(120);
  });

  it("matches Rust error prefixes only, never the path inside", async () => {
    expect(
      await msg("/p/a.csv", deps({ bytes: "statement file not found: /p/password-list.csv" })),
    ).toBe("a.csv was not found.");
    expect(
      await msg("/p/a.csv", deps({ bytes: "cannot read statement file: /empty/x is a directory" })),
    ).toBe("a.csv could not be read.");
    expect(await msg("/p/b.pdf", deps({ doc: "PDFium library not found: /lib/pdfium.so" }))).toBe(
      "b.pdf could not be read because the PDF reader is missing.",
    );
    expect(await msg("/p/a.csv", deps({ bytes: "statement file is empty: /p/a.csv" }))).toBe(
      "a.csv is empty.",
    );
    expect(
      await msg("/p/a.csv", deps({ bytes: "statement file is too large: 9 bytes (limit 1)" })),
    ).toBe("a.csv is too large (limit 10 MB).");
  });

  it("maps xlsx open failures: password versus not a valid workbook", async () => {
    const open = (message: string) => ({ kind: "open_failed", path: "/p/x.xlsx", message });
    expect(
      await msg("/p/x.xlsx", deps({ wb: open("Xlsx error: Workbook is password protected") })),
    ).toContain("password");
    expect(await msg("/p/x.xlsx", deps({ wb: open("Invalid zip archive") }))).toBe(
      "x.xlsx is not a valid Excel (.xlsx) file.",
    );
    expect(await msg("/p/x.xlsx", deps({ wb: { kind: "non_xlsx", path: "/p/x.xlsx" } }))).toBe(
      "x.xlsx is not a valid Excel (.xlsx) file.",
    );
  });

  it("explains the page limit and the not-a-PDF error", async () => {
    expect(await msg("/p/b.pdf", deps({ doc: "PDF has 61 pages; the limit is 60" }))).toBe(
      "b.pdf has more than 60 pages (limit 60).",
    );
    expect(await msg("/p/b.pdf", deps({ doc: "not a PDF" }))).toBe(
      "b.pdf is empty or not a valid PDF.",
    );
  });

  it("cleans float noise in number cells with string work only", async () => {
    const sheet = (texts: string[]): RawWorkbook => ({
      fileSha256: "x",
      sheets: [{ name: "S", cells: texts.map((t, i) => cell(i, 0, "number", t)) }],
    });
    const texts = [
      "0.30000000000000004",
      "3.2999999999999998",
      "-3.2999999999999998",
      "-3.3000000000000003",
      "1200",
      "1234.5",
      "0.3333",
      "12.50",
      "3.299999",
      "3.29999999000001",
      "0.000000001",
    ];
    const r = await read("/p/n.xlsx", V, deps({ wb: sheet(texts) }));
    const lines = (r.ok ? (r.attachment.text ?? "") : "").split("\n").slice(1);
    expect(lines).toEqual([
      "0.30",
      "3.30",
      "-3.30",
      "-3.30",
      "1200",
      "1234.5",
      "0.3333",
      "12.50",
      "3.299999",
      "3.30",
      "0.000000001",
    ]);
  });

  it("refuses xlsx and images over 10 MB", async () => {
    const big = new Uint8Array(mb10 + 1);
    expect(await msg("/p/x.xlsx", deps({ bytes: big }))).toContain("too large");
    expect(await msg("/p/x.png", deps({ bytes: big }), true)).toContain("too large");
  });

  it("refuses whitespace-only text", async () => {
    expect(await msg("/p/a.txt", deps({ bytes: enc(" \n\t ") }))).toBe("a.txt is empty.");
  });

  it("falls through blank OCR to page images", async () => {
    const d = deps({ doc: pdfDoc([], false, 2), ocr: true, ocrPages: (i) => page(i) });
    const r = await read("/p/s.pdf", { visionAvailable: true }, d);
    expect(r.ok && r.attachment.kind).toBe("image");
    expect(d.calls.filter((c) => c.startsWith("ocr"))).toHaveLength(2);
  });

  it("does not tell the user to install OCR when it is installed", async () => {
    const d = deps({ doc: pdfDoc([], false, 1), ocr: true, ocrPages: (i) => page(i) });
    const m = await msg("/p/s.pdf", d);
    expect(m).toContain("no readable text");
    expect(m).not.toContain("Install OCR");
  });

  it("names the pages that had no readable text", async () => {
    const doc = pdfDoc([page(0, "Hello"), page(1), page(2, "Bye"), page(3)]);
    const r = await read("/p/s.pdf", V, deps({ doc }));
    expect(r.ok && r.attachment.note).toBe("Pages 2, 4 have no readable text.");
    const one = await read("/p/s.pdf", V, deps({ doc: pdfDoc([page(0, "Hello"), page(1)]) }));
    expect(one.ok && one.attachment.note).toBe("Page 2 has no readable text.");
    const ocr = await read(
      "/p/s.pdf",
      V,
      deps({
        doc: pdfDoc([], false, 2),
        ocr: true,
        ocrPages: (i) => (i === 0 ? page(0, "Scan") : page(1)),
      }),
    );
    expect(ocr.ok && ocr.attachment.note).toBe("Page 2 has no readable text.");
  });

  it("shows the same name as the core cleaner for long, control and emoji names", () => {
    const names = [
      "a".repeat(200) + ".pdf",
      "x".repeat(119) + "😀tail.pdf",
      "x".repeat(118) + "😀😀.pdf",
      "tab\there\nline\u0007bell.csv",
      "  spaced   out  .txt",
      "😀".repeat(80) + ".md",
    ];
    for (const n of names) expect(askFileName(`/dir/${n}`)).toBe(cleanAttachmentName(n));
  });

  it("refuses NUL bytes that are not UTF-16 as not a text file", async () => {
    expect(await msg("/p/a.txt", deps({ bytes: Uint8Array.from([0x61, 0, 0x62, 0x63]) }))).toBe(
      "a.txt is not a text file.",
    );
    const u16 = Uint8Array.from([0xff, 0xfe, 0x41, 0x00]);
    expect(await msg("/p/a.txt", deps({ bytes: u16 }))).toBe("OK");
  });
});
