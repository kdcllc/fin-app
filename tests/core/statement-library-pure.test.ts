/** Pure statement-library functions; every value is invented. */
import { describe, expect, it } from "vitest";
import {
  StatementLibraryError,
  archiveFolderName,
  archiveFolderOf,
  buildMonthGrid,
  chunkPageText,
  cosineSimilarity,
  decodeEmbedding,
  encodeEmbedding,
  guessMonthFromFileName,
  guessStatementMonth,
  isStatementLibraryFile,
  ftsQueryFor,
  rankChunks,
  statementEmbedKey,
  statementYearRange,
  withEmbedPrefix,
  type StatementFile,
  type StoredStatementChunk,
} from "../../src/core";

function file(id: number, periodMonth: string | null): StatementFile {
  return {
    id,
    accountId: 1,
    periodMonth,
    archivedPath: `/b/${id}.pdf`,
    sha256: String(id).padStart(64, "0"),
    originalName: `${id}.pdf`,
    source: "upload",
    importId: null,
    endingBalanceCents: null,
    pageCount: null,
    indexedModel: null,
    indexedAt: null,
    indexError: null,
    monthGuessFailedHash: null,
    createdAt: "2025-01-01 00:00:00",
  };
}

function chunk(id: number, vec: number[]): StoredStatementChunk {
  return {
    id,
    fileId: 1,
    page: 1,
    ordinal: id,
    text: `c${id}`,
    model: "m",
    dims: vec.length,
    embedding: new Float32Array(vec),
  };
}

describe("isStatementLibraryFile", () => {
  it("accepts the five extensions in any case and rejects others", () => {
    for (const n of ["a.pdf", "a.OFX", "a.qfx", "a.Csv", "b.TXT"]) {
      expect(isStatementLibraryFile(n)).toBe(true);
    }
    for (const n of ["a.xlsx", "a.pdf.bak", "pdf", "a."]) {
      expect(isStatementLibraryFile(n)).toBe(false);
    }
  });
});

describe("guessStatementMonth", () => {
  it("takes the END month of a statement period", () => {
    expect(
      guessStatementMonth(["Statement Period: January 15, 2025 - February 14, 2025"], "x.pdf"),
    ).toEqual({ month: "2025-02", basis: "text" });
    expect(guessStatementMonth(["Period 03/01/2025 to 03/31/2025"], "x.pdf")).toEqual({
      month: "2025-03",
      basis: "text",
    });
  });
  it("reads closing, ending and statement dates", () => {
    expect(guessStatementMonth(["Closing Date: Sept 30, 2024"], "")).toEqual({
      month: "2024-09",
      basis: "text",
    });
    expect(guessStatementMonth(["x", "Statement Date 11/05/24"], "")).toEqual({
      month: "2024-11",
      basis: "text",
    });
    expect(guessStatementMonth(["Ending balance as of 2025-06-30 is 10"], "")).toEqual({
      month: "2025-06",
      basis: "text",
    });
    expect(guessStatementMonth(["Statement Period: Jan 1 - Jan 31, 2025"], "").month).toBe(
      "2025-01",
    );
  });
  it("falls back to the file name, then none", () => {
    expect(guessStatementMonth(["no dates here"], "acct_2025-04.pdf")).toEqual({
      month: "2025-04",
      basis: "filename",
    });
    expect(guessStatementMonth([], "acct 2025_07.pdf").month).toBe("2025-07");
    expect(guessStatementMonth([], "Acct March 2024.pdf").month).toBe("2024-03");
    expect(guessStatementMonth([], "2023-dec-stmt.pdf").month).toBe("2023-12");
    expect(guessStatementMonth(["nothing"], "notes.txt")).toEqual({ month: null, basis: "none" });
    expect(guessStatementMonth([], "acct_2025-13.pdf").basis).toBe("none");
  });
  it("prefers text over the file name", () => {
    expect(guessStatementMonth(["Statement Date: 02/28/2025"], "x_2024-01.pdf")).toEqual({
      month: "2025-02",
      basis: "text",
    });
  });
});

describe("guessStatementMonth month names near the word statement", () => {
  it.each([
    "statement February 2025",
    "February 2025 Statement",
    "Statement for Feb. 2025",
    "STATEMENT FOR Feb 2025",
  ])("reads %s", (text) => {
    expect(guessStatementMonth([text], "x.pdf")).toEqual({ month: "2025-02", basis: "text" });
  });

  it("prefers the month near the word statement over other months", () => {
    expect(
      guessStatementMonth([`Statement February 2025${" ".repeat(50)}March 2025`], "x.pdf").month,
    ).toBe("2025-02");
  });

  it("returns none for two distinct months without a keyword", () => {
    expect(guessStatementMonth(["January 2025 and March 2025"], "x.pdf")).toEqual({
      month: null,
      basis: "none",
    });
    expect(guessStatementMonth(["January 2025 and March 2025"], "2024-07.pdf").month).toBe(
      "2024-07",
    );
  });

  it("falls back to the one month all tokens name", () => {
    expect(guessStatementMonth(["on 03/04/2025 and March 2025"], "x.pdf")).toEqual({
      month: "2025-03",
      basis: "text",
    });
  });

  it("ignores a month-year token far from the word statement", () => {
    const far = `Statement ${"x".repeat(60)} January 2025 ${"y".repeat(5)} March 2025`;
    expect(guessStatementMonth([far], "x.pdf").month).toBeNull();
  });

  it("exports the file-name guess", () => {
    expect(guessMonthFromFileName("Checking 2025-12.pdf")).toBe("2025-12");
    expect(guessMonthFromFileName("notes.pdf")).toBeNull();
  });
});

describe("chunkPageText", () => {
  const words = Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ");
  it("covers every non-whitespace character and keeps page numbers", () => {
    const pages = [
      { page: 1, text: words },
      { page: 3, text: "short page" },
    ];
    const chunks = chunkPageText(pages, { maxChars: 100, overlap: 20 });
    expect(chunks.length).toBeGreaterThan(5);
    expect(chunks.every((c) => c.text.length <= 100)).toBe(true);
    expect(chunks.at(-1)).toMatchObject({ page: 3, text: "short page" });
    expect(chunks.map((c) => c.ordinal)).toEqual(chunks.map((_, i) => i));
    const joined = chunks.filter((c) => c.page === 1).map((c) => c.text);
    for (const w of words.split(" ")) {
      expect(joined.some((t) => t.split(" ").includes(w))).toBe(true);
    }
  });
  it("never splits mid-word when a space exists and drops whitespace-only text", () => {
    const chunks = chunkPageText([{ page: 1, text: words }], { maxChars: 50, overlap: 10 });
    const vocab = new Set(words.split(" "));
    for (const c of chunks) for (const w of c.text.split(" ")) expect(vocab.has(w)).toBe(true);
    expect(chunkPageText([{ page: 1, text: "  \n\t " }])).toEqual([]);
  });
  it("hard-splits a long unbroken run and covers it", () => {
    const run = "x".repeat(250);
    const chunks = chunkPageText([{ page: 2, text: run }], { maxChars: 100, overlap: 10 });
    expect(chunks.map((c) => c.text.length)).toEqual([100, 100, 50]);
    expect(chunks.map((c) => c.text).join("")).toBe(run);
  });
  it("defaults to about 1200 characters", () => {
    const long = Array.from({ length: 600 }, () => "abcd").join(" ");
    const chunks = chunkPageText([{ page: 1, text: long }]);
    expect(chunks.length).toBeGreaterThan(1);
    expect(Math.max(...chunks.map((c) => c.text.length))).toBeLessThanOrEqual(1200);
  });
});

describe("cosine and rank", () => {
  it("computes cosine similarity", () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
    expect(() => cosineSimilarity([1], [1, 2])).toThrow(StatementLibraryError);
  });
  it("ranks descending, ties by id, skipping dims mismatch", () => {
    const q = new Float32Array([1, 0]);
    const ranked = rankChunks(
      q,
      [chunk(5, [0, 1]), chunk(3, [1, 0]), chunk(2, [1, 0]), chunk(9, [1, 0, 0]), chunk(4, [1, 1])],
      10,
    );
    expect(ranked.map((r) => r.chunk.id)).toEqual([2, 3, 4, 5]);
    expect(rankChunks(q, [chunk(1, [1, 0]), chunk(2, [1, 0])], 1).map((r) => r.chunk.id)).toEqual([
      1,
    ]);
    expect(rankChunks(q, [chunk(1, [1, 0])], 0)).toEqual([]);
  });
});

describe("embedding encoding", () => {
  it("round-trips and matches the known base64", () => {
    const v = new Float32Array([1, -2.5, 0.125]);
    expect(decodeEmbedding(encodeEmbedding(v), 3)).toEqual(v);
    expect(encodeEmbedding(new Float32Array([1, -2.5]))).toBe("AACAPwAAIMA=");
  });
  it("rejects a wrong length and invalid base64", () => {
    const enc = encodeEmbedding(new Float32Array([1, 2]));
    expect(() => decodeEmbedding(enc, 3)).toThrow(StatementLibraryError);
    expect(() => decodeEmbedding("not base64!!", 2)).toThrow(StatementLibraryError);
    expect(() => decodeEmbedding("AAA", 1)).toThrow(StatementLibraryError);
  });
});

describe("month grid", () => {
  const files = [file(1, "2025-02"), file(2, "2025-02"), file(3, null), file(4, "2024-12")];
  it("builds 12 cells per year, undated files excluded", () => {
    const grid = buildMonthGrid(files, [2024, 2025]);
    expect(grid.map((r) => r.year)).toEqual([2024, 2025]);
    expect(grid[1].months).toHaveLength(12);
    expect(grid[1].months.map((m) => m.month)[0]).toBe("2025-01");
    expect(grid[1].months[1].files.map((f) => f.id)).toEqual([1, 2]);
    expect(grid[0].months[11].files.map((f) => f.id)).toEqual([4]);
    expect(
      grid
        .flatMap((r) => r.months)
        .flatMap((m) => m.files)
        .map((f) => f.id),
    ).not.toContain(3);
  });
  it("ranges from the oldest data year to the current year", () => {
    expect(statementYearRange(files, 2026)).toEqual([2024, 2025, 2026]);
    expect(statementYearRange([file(1, null)], 2026)).toEqual([2026]);
    expect(statementYearRange([], 2026)).toEqual([2026]);
  });
  it("always includes the current year, even when every dated file is later", () => {
    expect(statementYearRange([file(1, "2028-02")], 2026)).toEqual([2026, 2027, 2028]);
    expect(statementYearRange([file(1, "2026-02")], 2026)).toEqual([2026]);
  });
});

describe("embedding model key and prefixes", () => {
  it("prefixes only the nomic-embed-text family and gives it its own key", () => {
    expect(withEmbedPrefix("nomic-embed-text:latest", "query", "rent")).toBe("search_query: rent");
    expect(withEmbedPrefix("Nomic-Embed-Text", "document", "rent")).toBe("search_document: rent");
    expect(withEmbedPrefix("mxbai-embed-large", "query", "rent")).toBe("rent");
    expect(statementEmbedKey("nomic-embed-text")).not.toBe("nomic-embed-text");
    expect(statementEmbedKey("mxbai-embed-large")).toBe("mxbai-embed-large");
  });
});

describe("archive folders and the keyword query", () => {
  it("names folders like the Rust sanitizer and reads the folder from a path", () => {
    expect(archiveFolderName("Harbor/Checking: 1")).toBe("Harbor_Checking_ 1");
    expect(archiveFolderName("  ..  ")).toBe("Unassigned");
    expect(archiveFolderOf("/book/statements/Old Name/2024/Old Name 2024-01.pdf")).toBe("Old Name");
    expect(archiveFolderOf("C:\\book\\statements\\Old Name\\2024\\x.pdf")).toBe("Old Name");
    expect(archiveFolderOf("/elsewhere/2024/x.pdf")).toBeNull();
    expect(archiveFolderOf("/book/statements/Acct/misc/x.pdf")).toBeNull();
  });

  it("builds a quoted OR query from the words, or null without any", () => {
    expect(ftsQueryFor("Rent, paid: 2025!")).toBe('"rent" OR "paid" OR "2025"');
    expect(ftsQueryFor("a ? !")).toBeNull();
    expect(ftsQueryFor('say "NEAR(x)"')).toBe('"say" OR "near"');
  });
});
