import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, archiveMock, listMock, readMock, revealMock } = vi.hoisted(() => ({
  listMock: vi.fn(),
  invokeMock: vi.fn(),
  archiveMock: vi.fn(),
  readMock: vi.fn(),
  revealMock: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock, Channel: class {} }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: revealMock }));
vi.mock("../src/import-archive", () => ({
  archiveImportFile: archiveMock,
  listStatementArchiveFiles: listMock,
}));
vi.mock("../src/statement-file", () => ({ readStatementFile: readMock }));

import { statementEmbedKey } from "../src/core";
import {
  archiveLabelFor,
  backfillImportedStatements,
  guessMonthForFile,
  MAX_LISTED_FILES,
  indexPendingStatements,
  indexStatementFile,
  registerImportedStatement,
  syncAccountStatements,
  revealStatementFile,
  storeStatementFile,
} from "../src/statement-library";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let accountId: number;
const BASE = "http://127.0.0.1:11434";

const page = (text: string, index = 0) => ({
  index,
  width: 100,
  height: 100,
  runs: text === "" ? [] : [{ text, x: 0, y: 0, width: 1, height: 1, font_size: 10 }],
});

/** Routes the Tauri commands the pipeline uses. */
function route(opts: {
  pdfPages?: string[];
  ocr?: boolean;
  ocrText?: string;
  embedFail?: boolean;
  pdfFail?: boolean;
}) {
  invokeMock.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "pdf_extract_text") {
      if (opts.pdfFail) throw new Error("bad pdf");
      const pages = (opts.pdfPages ?? []).map((p, i) => page(p, i));
      return { page_count: pages.length, pages, has_text_layer: true, sha256: "s" };
    }
    if (cmd === "ocr_models_status") return { installed: opts.ocr === true };
    if (cmd === "ocr_pdf_page") {
      if (opts.ocrText !== undefined) return page(opts.ocrText);
      throw new Error("no ocr");
    }
    if (cmd === "llm_embed") {
      if (opts.embedFail) throw { kind: "unreachable", message: "down" };
      return (args.inputs as string[]).map(() => [1, 0, 0]);
    }
    throw new Error(`unexpected command ${cmd}`);
  });
}

beforeEach(async () => {
  invokeMock.mockReset();
  archiveMock.mockReset();
  listMock.mockReset();
  readMock.mockReset();
  revealMock.mockReset();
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
});
afterEach(() => t.close());

async function addFile(path: string, sha: string) {
  return (
    await t.repos.statementLibrary.add({
      accountId,
      archivedPath: path,
      sha256: sha.repeat(64).slice(0, 64),
      originalName: path.split("/").pop() ?? path,
      source: "upload",
    })
  ).file;
}

describe("store and register", () => {
  it("stores an upload row, names it by month, and dedups", async () => {
    archiveMock.mockResolvedValue({
      archivedPath: "/book/statements/Checking Q/2025/Checking Q 2025-03.pdf",
      sha256: "d".repeat(64),
      deduplicated: false,
    });
    const args = {
      repos: t.repos,
      sourcePath: "/in/some.pdf",
      accountId,
      accountLabel: "Checking Q",
      month: "2025-03",
      endingBalanceCents: 12345,
    };
    const first = await storeStatementFile(args);
    expect(first.deduplicated).toBe(false);
    expect(first.file).toMatchObject({
      source: "upload",
      periodMonth: "2025-03",
      endingBalanceCents: 12345,
    });
    expect(archiveMock).toHaveBeenCalledWith(
      expect.objectContaining({ year: 2025, targetName: "Checking Q 2025-03.pdf" }),
    );
    const second = await storeStatementFile(args);
    expect(second.deduplicated).toBe(true);
    expect(second.file.id).toBe(first.file.id);
  });

  it("refuses a non-library file type before any copy", async () => {
    await expect(
      storeStatementFile({
        repos: t.repos,
        sourcePath: "/in/photo.exe",
        accountId,
        accountLabel: "x",
        month: null,
        endingBalanceCents: null,
      }),
    ).rejects.toThrow(/not a statement file type/);
    expect(archiveMock).not.toHaveBeenCalled();
  });

  it("registers an import once", async () => {
    const imp = await t.db.execute(
      `INSERT INTO statement_imports (account_id, format, source_file, content_hash, period_end, archived_path, archived_sha256)
       VALUES (?, 'ofx', 'f.ofx', 'h-reg', '2025-04-30', ?, ?)`,
      [accountId, "/book/statements/a/2025/f.ofx", "e".repeat(64)],
    );
    const args = {
      repos: t.repos,
      importId: imp.lastInsertId as number,
      accountId,
      archivedPath: "/book/statements/a/2025/f.ofx",
      sha256: "e".repeat(64),
      periodEnd: "2025-04-30",
    };
    await registerImportedStatement(args);
    await registerImportedStatement(args);
    const all = await t.repos.statementLibrary.listAll();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ source: "import", periodMonth: "2025-04" });
  });

  it("guesses a month from PDF text, else the filename", async () => {
    route({ pdfPages: ["Statement period March 2025"] });
    expect((await guessMonthForFile("/x/s.pdf")).basis).toBe("text");
    expect(await guessMonthForFile("/x/stmt-2024-11.csv")).toMatchObject({
      month: "2024-11",
      basis: "filename",
    });
  });

  it("backfills and reveals", async () => {
    expect(await backfillImportedStatements(t.repos)).toEqual({ added: 0, skipped: 0 });
    await revealStatementFile("/a/b.pdf");
    expect(revealMock).toHaveBeenCalledWith("/a/b.pdf");
  });
});

describe("indexing", () => {
  it("indexes a CSV as page 1 with the model", async () => {
    route({});
    readMock.mockResolvedValue(new TextEncoder().encode("date,amount\n2025-01-02,5.00\n"));
    const f = await addFile("/book/s/a.csv", "a");
    await indexStatementFile({ repos: t.repos, fileId: f.id, model: "embed-x", baseUrl: BASE });
    const chunks = await t.repos.statementLibrary.chunks({});
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((c) => c.page === 1 && c.model === "embed-x")).toBe(true);
    expect((await t.repos.statementLibrary.get(f.id))?.indexedModel).toBe("embed-x");
  });

  it("indexes PDF pages with page numbers", async () => {
    route({ pdfPages: ["first page text", "second page text"] });
    const f = await addFile("/book/s/a.pdf", "b");
    await indexStatementFile({ repos: t.repos, fileId: f.id, model: "embed-x", baseUrl: BASE });
    const pages = (await t.repos.statementLibrary.chunks({})).map((c) => c.page).sort();
    expect(pages).toEqual([1, 2]);
  });

  it("records index_error when scanned pages lack OCR models, keeping text pages", async () => {
    route({ pdfPages: ["has text", ""], ocr: false });
    const f = await addFile("/book/s/a.pdf", "c");
    await indexStatementFile({ repos: t.repos, fileId: f.id, model: "embed-x", baseUrl: BASE });
    const row = await t.repos.statementLibrary.get(f.id);
    expect(row?.indexError).toBe("scanned pages need OCR models");
    expect(await t.repos.statementLibrary.chunks({})).toHaveLength(1);
  });

  it("records index_error and rethrows when embedding fails", async () => {
    route({ pdfPages: ["some text"], embedFail: true });
    const f = await addFile("/book/s/a.pdf", "d");
    await expect(
      indexStatementFile({ repos: t.repos, fileId: f.id, model: "embed-x", baseUrl: BASE }),
    ).rejects.toThrow(/down/);
    expect((await t.repos.statementLibrary.get(f.id))?.indexError).toMatch(/down/);
  });

  it("continues past a failing file when indexing pending files", async () => {
    route({ pdfPages: ["some text"] });
    readMock.mockResolvedValue(new TextEncoder().encode("ok text"));
    await addFile("/book/s/bad.pdf", "e");
    const good = await addFile("/book/s/good.csv", "f");
    invokeMock.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "pdf_extract_text") throw new Error("bad pdf");
      if (cmd === "llm_embed") return (args.inputs as string[]).map(() => [1, 0]);
      throw new Error("unexpected");
    });
    const progress = vi.fn();
    const r = await indexPendingStatements({
      repos: t.repos,
      model: "embed-x",
      baseUrl: BASE,
      onProgress: progress,
    });
    expect(r).toEqual({ indexed: 1, failed: 1 });
    expect((await t.repos.statementLibrary.get(good.id))?.indexedModel).toBe("embed-x");
    expect(progress).toHaveBeenLastCalledWith({ done: 2, total: 2 });
  });
});

describe("registerImportedStatement month fallback", () => {
  it("guesses the month from the archived file name when periodEnd is null", async () => {
    route({});
    await t.db.execute(
      `INSERT INTO statement_imports (id, account_id, format, source_file, content_hash)
       VALUES (1, ?, 'ofx', 's.ofx', 'h')`,
      [accountId],
    );
    await registerImportedStatement({
      repos: t.repos,
      importId: 1,
      accountId,
      archivedPath: "/book/statements/Checking Q/2025/Checking 2025-12.pdf",
      sha256: "c".repeat(64),
      periodEnd: null,
    });
    const rows = await t.repos.statementLibrary.listByAccount(accountId);
    expect(rows.map((r) => r.periodMonth)).toEqual(["2025-12"]);
  });
});

describe("syncAccountStatements", () => {
  const f = (name: string, sha: string, path = `/book/statements/Checking Q/2025/${name}`) => ({
    path,
    name,
    year: 2025,
    sha256: sha.repeat(64),
  });
  const run = () =>
    syncAccountStatements({ repos: t.repos, accountId, accountLabel: "Checking Q" });

  it("registers folder files with month from name, text and none; skips known and dismissed", async () => {
    route({ pdfPages: ["Statement for February 2025"] });
    await addFile("/book/statements/Checking Q/2025/known.pdf", "1".repeat(64));
    const dismissedFile = await addFile("/x/gone.pdf", "2".repeat(64));
    await t.repos.statementLibrary.remove(dismissedFile.id);
    listMock.mockResolvedValue([
      f("known.pdf", "1"),
      f("gone.pdf", "2"),
      f("Checking 2025-03.pdf", "3"),
      f("scan.pdf", "4"),
      f("notes.txt", "5"),
    ]);
    invokeMock.mockImplementation(async (cmd: string, args: { path: string }) => {
      if (cmd !== "pdf_extract_text") throw new Error(`unexpected ${cmd}`);
      if (args.path.endsWith("scan.pdf")) {
        return {
          page_count: 1,
          pages: [page("Statement for February 2025")],
          has_text_layer: true,
          sha256: "s",
        };
      }
      return { page_count: 1, pages: [page("nothing here")], has_text_layer: true, sha256: "s" };
    });
    const first = await run();
    expect(first).toEqual({
      fromImports: 0,
      fromFolder: 3,
      monthsFilled: 0,
      failed: 0,
      skipped: [],
    });
    const rows = await t.repos.statementLibrary.listByAccount(accountId);
    const byName = Object.fromEntries(rows.map((r) => [r.originalName, r.periodMonth]));
    expect(byName["Checking 2025-03.pdf"]).toBe("2025-03");
    expect(byName["scan.pdf"]).toBe("2025-02");
    expect(byName["notes.txt"]).toBeNull();
    expect(byName["gone.pdf"]).toBeUndefined();
    expect((await run()).fromFolder).toBe(0);
  });

  it("counts a failing add and still registers the others; listing errors reject", async () => {
    route({});
    listMock.mockResolvedValue([f("a 2025-01.pdf", "a"), f("b 2025-02.pdf", "b")]);
    const lib = t.repos.statementLibrary;
    const realAdd = lib.add.bind(lib);
    const spy = vi.spyOn(lib, "add").mockImplementation(async (input) => {
      if (input.originalName.startsWith("a ")) throw new Error("disk");
      return realAdd(input);
    });
    expect(await run()).toMatchObject({ fromFolder: 1, failed: 1 });
    spy.mockRestore();
    listMock.mockRejectedValue(new Error("No book is open"));
    await expect(run()).rejects.toThrow("No book is open");
  });

  it("never re-adds the file of an undone import, and syncs import history", async () => {
    route({});
    await t.db.execute(
      `INSERT INTO statement_imports (id, account_id, format, source_file, content_hash, archived_path, archived_sha256, undone_at)
       VALUES (1, ?, 'ofx', 's.ofx', 'h', '/book/statements/Checking Q/2025/u.ofx', ?, '2025-05-01 00:00:00')`,
      [accountId, "9".repeat(64)],
    );
    await t.db.execute(
      `INSERT INTO statement_imports (id, account_id, format, source_file, content_hash, archived_path, archived_sha256, period_end)
       VALUES (2, ?, 'ofx', 't.ofx', 'h2', '/book/statements/Checking Q/2025/t.ofx', ?, '2025-04-30')`,
      [accountId, "8".repeat(64)],
    );
    listMock.mockResolvedValue([f("u.ofx", "9"), f("t.ofx", "8")]);
    expect(await run()).toEqual({
      fromImports: 1,
      fromFolder: 0,
      monthsFilled: 0,
      failed: 0,
      skipped: [],
    });
    const rows = await t.repos.statementLibrary.listByAccount(accountId);
    expect(rows.map((r) => r.originalName)).toEqual(["t.ofx"]);
  });

  it("fills a null month from the file name", async () => {
    route({});
    await t.repos.statementLibrary.add({
      accountId,
      archivedPath: "/p/Checking 2025-06.pdf",
      sha256: "7".repeat(64),
      originalName: "Checking 2025-06.pdf",
      source: "upload",
    });
    listMock.mockResolvedValue([]);
    expect(await run()).toMatchObject({ monthsFilled: 1 });
    expect((await t.repos.statementLibrary.listByAccount(accountId))[0].periodMonth).toBe(
      "2025-06",
    );
  });

  it("returns one shared run to concurrent callers", async () => {
    route({});
    listMock.mockResolvedValue([f("c 2025-04.pdf", "c"), f("d 2025-05.pdf", "d")]);
    const [x, y] = await Promise.all([run(), run()]);
    expect(x).toEqual(y);
    expect(x).toMatchObject({ fromFolder: 2, failed: 0 });
    expect((await t.repos.statementLibrary.listByAccount(accountId)).length).toBe(2);
    expect(listMock).toHaveBeenCalledTimes(1);
  });
});

describe("guessMonthForFile through the pdf wrapper", () => {
  it("reads a scanned first page with OCR when the models are installed", async () => {
    route({
      pdfPages: [""],
      ocr: true,
      ocrText: "Statement Period March 1, 2025 - March 31, 2025",
    });
    expect(await guessMonthForFile("/in/scan.pdf")).toEqual({ month: "2025-03", basis: "text" });
    expect(invokeMock).toHaveBeenCalledWith(
      "ocr_pdf_page",
      expect.objectContaining({ pageIndex: 0 }),
    );
  });

  it("does not run OCR when the models are missing, and falls back to the file name", async () => {
    route({
      pdfPages: [""],
      ocr: false,
      ocrText: "Statement Period March 1, 2025 - March 31, 2025",
    });
    expect(await guessMonthForFile("/in/scan 2024-11.pdf")).toEqual({
      month: "2024-11",
      basis: "filename",
    });
    expect(invokeMock).not.toHaveBeenCalledWith("ocr_pdf_page", expect.anything());
  });
});

describe("nomic-embed-text prefixes at indexing", () => {
  it("embeds chunks with search_document: and stores them under the prefixed key", async () => {
    route({});
    readMock.mockResolvedValue(new TextEncoder().encode("rent paid in full"));
    const file = await addFile("/book/statements/Checking Q/2025/r.txt", "e");
    await indexStatementFile({
      repos: t.repos,
      fileId: file.id,
      model: "nomic-embed-text",
      baseUrl: BASE,
    });
    const call = invokeMock.mock.calls.find((c) => c[0] === "llm_embed");
    expect((call?.[1] as { inputs: string[] }).inputs).toEqual([
      "search_document: rent paid in full",
    ]);
    const stored = await t.repos.statementLibrary.get(file.id);
    expect(stored?.indexedModel).toBe(statementEmbedKey("nomic-embed-text"));
    // The stored text stays clean; only the embedding input carried the prefix.
    expect((await t.repos.statementLibrary.chunks({}))[0].text).toBe("rent paid in full");
    // Rows embedded under the plain name are flagged for a rebuild.
    await t.db.execute(
      "UPDATE statement_files SET indexed_model = 'nomic-embed-text' WHERE id = ?",
      [file.id],
    );
    const r = await indexPendingStatements({
      repos: t.repos,
      model: "nomic-embed-text",
      baseUrl: BASE,
    });
    expect(r).toEqual({ indexed: 1, failed: 0 });
    expect((await t.repos.statementLibrary.get(file.id))?.indexedModel).toBe(
      statementEmbedKey("nomic-embed-text"),
    );
  });
});

describe("sync: failed month guess cache, renamed folders, skips", () => {
  const f = (name: string, sha: string, path: string) => ({
    path,
    name,
    year: 2025,
    sha256: sha.repeat(64),
  });
  const run = (label = "Checking Q") =>
    syncAccountStatements({ repos: t.repos, accountId, accountLabel: label });

  it("guesses an unguessable file once, then not again until it is a different file", async () => {
    route({ pdfPages: ["nothing useful here"] });
    const file = await addFile("/book/statements/Checking Q/2025/mystery.pdf", "5");
    listMock.mockResolvedValue({ files: [], skipped: [] });
    await run();
    const extractCalls = () =>
      invokeMock.mock.calls.filter((c) => c[0] === "pdf_extract_text").length;
    expect(extractCalls()).toBe(1);
    expect((await t.repos.statementLibrary.get(file.id))?.monthGuessFailedHash).toBe(file.sha256);
    await run();
    await run();
    expect(extractCalls()).toBe(1);
    // A PDF whose text cannot be read (lock, IO error) is not cached: it is retried next run.
    route({ pdfFail: true });
    const other = await addFile("/book/statements/Checking Q/2025/other.pdf", "6");
    invokeMock.mockClear();
    const res = await run();
    expect(res.failed).toBe(1);
    expect((await t.repos.statementLibrary.get(other.id))?.monthGuessFailedHash).toBeNull();
    await run();
    expect(invokeMock.mock.calls.filter((c) => c[0] === "pdf_extract_text")).toHaveLength(2);
  });

  it("caps the combined listing of the folder and its aliases", async () => {
    route({ pdfPages: ["nothing useful here"] });
    const mk = (n: number) =>
      f(
        `x${n}.pdf`,
        n.toString(16).padStart(64, "0"),
        `/book/statements/Checking Q/2025/x${n}.pdf`,
      );
    listMock.mockResolvedValue({
      files: Array.from({ length: MAX_LISTED_FILES + 3 }, (_, i) => mk(i)),
      skipped: [],
    });
    const res = await run();
    expect(res.fromFolder).toBe(MAX_LISTED_FILES);
    expect(res.skipped.some((m) => m.includes("3 files beyond"))).toBe(true);
  }, 60000);

  it("caches a failed guess for a folder file as it is registered", async () => {
    route({ pdfPages: ["nothing useful here"] });
    listMock.mockResolvedValue({
      files: [f("blank.pdf", "7", "/book/statements/Checking Q/2025/blank.pdf")],
      skipped: [],
    });
    await run();
    const [row] = await t.repos.statementLibrary.listByAccount(accountId);
    expect(row.monthGuessFailedHash).toBe(row.sha256);
    invokeMock.mockClear();
    await run();
    expect(invokeMock.mock.calls.filter((c) => c[0] === "pdf_extract_text")).toHaveLength(0);
  });

  it("scans the old-name folder of a renamed account and reports skipped entries", async () => {
    route({});
    await addFile("/book/statements/Old Name/2024/Old Name 2024-05.pdf", "8");
    listMock.mockImplementation(async (label: string) =>
      label === "Old Name"
        ? {
            files: [
              f("Old Name 2024-06.pdf", "9", "/book/statements/Old Name/2024/Old Name 2024-06.pdf"),
            ],
            skipped: ["cannot read folder /book/statements/Old Name/2023: denied"],
          }
        : { files: [], skipped: [] },
    );
    const result = await run("Checking Q");
    expect(listMock.mock.calls.map((c) => c[0])).toEqual(["Checking Q", "Old Name"]);
    expect(result).toMatchObject({
      fromFolder: 1,
      skipped: ["cannot read folder /book/statements/Old Name/2023: denied"],
    });
    expect(await t.repos.statementLibrary.listFolderAliases(accountId)).toEqual(["Old Name"]);
    // The alias is remembered: a later run scans it again even with no row left in it.
    for (const row of await t.repos.statementLibrary.listAll())
      await t.repos.statementLibrary.remove(row.id);
    listMock.mockClear();
    await run("Checking Q");
    expect(listMock.mock.calls.map((c) => c[0])).toEqual(["Checking Q", "Old Name"]);
  });

  it("gives two accounts whose names sanitize to one folder different folders", async () => {
    const root = await t.repos.ledger.getSystemAccount("root_asset");
    const second = (
      await t.repos.ledger.insertAccount({
        name: "Checking/Q",
        type: "ASSET",
        subtype: "bank",
        parent_id: root!.id,
      })
    ).id;
    expect(await archiveLabelFor(t.repos, accountId, "Checking Q")).toBe("Checking Q");
    // "Checking/Q" becomes folder "Checking_Q" - distinct from "Checking Q", no clash.
    expect(await archiveLabelFor(t.repos, second, "Checking/Q")).toBe("Checking/Q");
    const third = (
      await t.repos.ledger.insertAccount({
        name: "Checking?Q",
        type: "ASSET",
        subtype: "bank",
        parent_id: root!.id,
      })
    ).id;
    // "Checking?Q" sanitizes to the same folder as the lower-id "Checking/Q": it gets its id.
    expect(await archiveLabelFor(t.repos, third, "Checking?Q")).toBe(`Checking?Q (${third})`);
  });

  it("does not take a file another account's library already holds", async () => {
    route({});
    const root = await t.repos.ledger.getSystemAccount("root_asset");
    const other = (
      await t.repos.ledger.insertAccount({
        name: "Other",
        type: "ASSET",
        subtype: "bank",
        parent_id: root!.id,
      })
    ).id;
    await t.repos.statementLibrary.add({
      accountId: other,
      archivedPath: "/book/statements/Checking Q/2025/shared 2025-01.pdf",
      sha256: "1".repeat(64),
      originalName: "shared 2025-01.pdf",
      source: "upload",
    });
    listMock.mockResolvedValue({
      files: [f("shared 2025-01.pdf", "2", "/book/statements/Checking Q/2025/shared 2025-01.pdf")],
      skipped: [],
    });
    expect(await run()).toMatchObject({ fromFolder: 0 });
  });
});

describe("registering an import after a folder sync stored the same file", () => {
  it("leaves one row that carries the import id", async () => {
    route({});
    const path = "/book/statements/Checking Q/2025/Checking Q 2025-01.ofx";
    const sha = "4".repeat(64);
    // The folder sync won the race and stored the file as an upload.
    await t.repos.statementLibrary.add({
      accountId,
      archivedPath: path,
      sha256: sha,
      originalName: "Checking Q 2025-01.ofx",
      source: "upload",
      periodMonth: "2025-01",
    });
    await t.db.execute(
      `INSERT INTO statement_imports (id, account_id, format, source_file, content_hash) VALUES (1, ?, 'ofx', 's.ofx', 'h')`,
      [accountId],
    );
    await registerImportedStatement({
      repos: t.repos,
      importId: 1,
      accountId,
      archivedPath: path,
      sha256: sha,
      periodEnd: "2025-01-31",
    });
    const rows = await t.repos.statementLibrary.listAll();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "upload", importId: 1 });
  });
});
