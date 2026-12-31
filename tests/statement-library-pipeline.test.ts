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

import {
  backfillImportedStatements,
  guessMonthForFile,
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
    if (cmd === "ocr_pdf_page") throw new Error("no ocr");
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
      parent_id: root.id,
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
    expect(first).toEqual({ fromImports: 0, fromFolder: 3, monthsFilled: 0, failed: 0 });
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
    expect(await run()).toEqual({ fromImports: 1, fromFolder: 0, monthsFilled: 0, failed: 0 });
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
