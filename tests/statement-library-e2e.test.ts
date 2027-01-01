import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, archiveMock, readMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  archiveMock: vi.fn(),
  readMock: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock, Channel: class {} }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("../src/import-archive", () => ({ archiveImportFile: archiveMock }));
vi.mock("../src/statement-file", () => ({ readStatementFile: readMock }));

import { createStatementSearchTools } from "../src/core";
import type { AgentToolContext } from "../src/core";
import { createOllamaEmbedPort } from "../src/llm-bridge";
import {
  backfillImportedStatements,
  indexPendingStatements,
  storeStatementFile,
} from "../src/statement-library";
import { openTestDb, type TestDb } from "./support/test-db";

interface Fixture {
  name: string;
  pages: string[];
}
const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures/statements/library");
const load = (n: string): Fixture => JSON.parse(readFileSync(join(dir, n), "utf8")) as Fixture;
const JAN = load("example-bank-2025-01.json");
const FEB = load("example-bank-2025-02.json");
const BY_PATH: Record<string, Fixture> = {
  "/book/statements/jan.pdf": JAN,
  "/book/statements/feb.pdf": FEB,
};

const BASE = "http://127.0.0.1:11434";
let t: TestDb;
let accountId: number;
let embedModelDims = 3;

/** Keyword embedding: rent -> [1,0,0], grocery -> [0,1,0], else [0,0,1]. Dimension toggles by model. */
function vec(text: string): number[] {
  const l = text.toLowerCase();
  const v = l.includes("rent") ? [1, 0, 0] : l.includes("grocery") ? [0, 1, 0] : [0, 0, 1];
  return embedModelDims === 3 ? v : [...v, 0];
}

function wireInvoke() {
  invokeMock.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "pdf_extract_text") {
      const fx = BY_PATH[args.path as string];
      if (!fx) throw new Error("unknown file");
      return {
        page_count: fx.pages.length,
        has_text_layer: true,
        sha256: "s",
        pages: fx.pages.map((text, index) => ({
          index,
          width: 100,
          height: 100,
          runs: [{ text, x: 0, y: 0, width: 1, height: 1, font_size: 10 }],
        })),
      };
    }
    if (cmd === "llm_embed") return (args.inputs as string[]).map(vec);
    throw new Error(`unexpected command ${cmd}`);
  });
}

function ctx(): AgentToolContext {
  return { repos: t.repos, today: "2025-03-01", sqlTool: null };
}
function searchTool(model = "embed-a") {
  return createStatementSearchTools({ embed: createOllamaEmbedPort(BASE), model })[0];
}
type Hit = { file: string; month: string; page: number; citation: string };
async function search(args: Record<string, unknown>, model = "embed-a"): Promise<Hit[]> {
  const r = await searchTool(model).run(args, ctx());
  if (!r.ok) throw new Error(r.error.message);
  return (r.data as { hits: Hit[] }).hits;
}

beforeEach(async () => {
  invokeMock.mockReset();
  archiveMock.mockReset();
  readMock.mockReset();
  embedModelDims = 3;
  wireInvoke();
  t = openTestDb();
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  accountId = (
    await t.repos.ledger.insertAccount({
      name: "Example Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: root!.id,
    })
  ).id;
});
afterEach(() => t.close());

async function storeBoth(): Promise<{ jan: number; feb: number }> {
  const store = async (path: string, month: string, sha: string) => {
    archiveMock.mockResolvedValueOnce({
      archivedPath: path,
      sha256: sha.repeat(64),
      deduplicated: false,
    });
    return (
      await storeStatementFile({
        repos: t.repos,
        sourcePath: `/in/${path.split("/").pop()}`,
        accountId,
        accountLabel: "Example Checking",
        month,
        endingBalanceCents: null,
      })
    ).file.id;
  };
  const jan = await store("/book/statements/jan.pdf", "2025-01", "a");
  const feb = await store("/book/statements/feb.pdf", "2025-02", "b");
  return { jan, feb };
}

describe("store -> index -> search_statements -> citation", () => {
  it("returns the filtered top hit with file, month, page and citation token", async () => {
    const { jan, feb } = await storeBoth();
    const r = await indexPendingStatements({ repos: t.repos, model: "embed-a", baseUrl: BASE });
    expect(r).toEqual({ indexed: 2, failed: 0 });

    const all = await search({ query: "rent payment" });
    expect(all).toHaveLength(4);
    // both rent pages outrank the others
    expect(new Set(all.slice(0, 2).map((h) => h.citation))).toEqual(
      new Set([`[statement:${jan}#p2]`, `[statement:${feb}#p1]`]),
    );

    const janOnly = await search({
      query: "rent payment",
      account: "Example Checking",
      from_month: "2025-01",
      to_month: "2025-01",
    });
    expect(janOnly.every((h) => h.month === "2025-01")).toBe(true);
    expect(janOnly[0]).toMatchObject({
      file: "jan.pdf",
      month: "2025-01",
      page: 2,
      citation: `[statement:${jan}#p2]`,
    });

    const febOnly = await search({ query: "rent payment", from_month: "2025-02" });
    expect(febOnly[0]).toMatchObject({
      file: "feb.pdf",
      month: "2025-02",
      page: 1,
      citation: `[statement:${feb}#p1]`,
    });
    expect(febOnly.every((h) => h.month === "2025-02")).toBe(true);
  });

  it("the account filter leaves out a second account's matching statement", async () => {
    await storeBoth();
    const root = await t.repos.ledger.getSystemAccount("root_asset");
    const other = (
      await t.repos.ledger.insertAccount({
        name: "Second Savings",
        type: "ASSET",
        subtype: "savings",
        parent_id: root!.id,
      })
    ).id;
    // The same rent page, stored under another account.
    BY_PATH["/book/statements/other-jan.pdf"] = JAN;
    archiveMock.mockResolvedValueOnce({
      archivedPath: "/book/statements/other-jan.pdf",
      sha256: "c".repeat(64),
      deduplicated: false,
    });
    const otherFile = (
      await storeStatementFile({
        repos: t.repos,
        sourcePath: "/in/other-jan.pdf",
        accountId: other,
        accountLabel: "Second Savings",
        month: "2025-01",
        endingBalanceCents: null,
      })
    ).file.id;
    await indexPendingStatements({ repos: t.repos, model: "embed-a", baseUrl: BASE });

    const everyone = await search({ query: "rent payment" });
    expect(everyone.some((h) => h.citation.startsWith(`[statement:${otherFile}#`))).toBe(true);
    const mine = await search({ query: "rent payment", account: "Example Checking" });
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.some((h) => h.citation.startsWith(`[statement:${otherFile}#`))).toBe(false);
    const theirs = await search({ query: "rent payment", account: "Second Savings" });
    expect(theirs.every((h) => h.citation.startsWith(`[statement:${otherFile}#`))).toBe(true);
    delete BY_PATH["/book/statements/other-jan.pdf"];
  });

  it("ranks the best semantic match first for a different query", async () => {
    const { feb } = await storeBoth();
    await indexPendingStatements({ repos: t.repos, model: "embed-a", baseUrl: BASE });
    const hits = await search({ query: "grocery" });
    expect(hits[0].citation).toBe(`[statement:${feb}#p2]`);
  });

  it("re-indexing after a model change replaces the chunks", async () => {
    await storeBoth();
    await indexPendingStatements({ repos: t.repos, model: "embed-a", baseUrl: BASE });
    expect(await t.repos.statementLibrary.needingIndex("embed-a")).toHaveLength(0);
    expect(await t.repos.statementLibrary.needingIndex("embed-b")).toHaveLength(2);

    embedModelDims = 4;
    const r = await indexPendingStatements({ repos: t.repos, model: "embed-b", baseUrl: BASE });
    expect(r).toEqual({ indexed: 2, failed: 0 });

    const chunks = await t.repos.statementLibrary.chunks({});
    expect(chunks).toHaveLength(4);
    expect(chunks.every((c) => c.model === "embed-b")).toBe(true);
    // old model no longer searchable, new one is
    const old = await searchTool("embed-a").run({ query: "rent" }, ctx());
    expect(old).toMatchObject({ ok: false, error: { code: "not_indexed" } });
    expect((await search({ query: "rent" }, "embed-b")).length).toBe(4);
  });
});

describe("backfill from imports", () => {
  it("adds archived, not-undone imports and skips an undone one", async () => {
    const ins = (hash: string, path: string | null, sha: string | null, undone: boolean) =>
      t.db.execute(
        `INSERT INTO statement_imports (account_id, format, source_file, content_hash, period_end, archived_path, archived_sha256, undone_at)
         VALUES (?, 'ofx', 'f.ofx', ?, '2025-04-30', ?, ?, ${undone ? "'2025-05-01 00:00:00'" : "NULL"})`,
        [accountId, hash, path, sha],
      );
    await ins("h1", "/book/statements/live.ofx", "c".repeat(64), false);
    await ins("h2", "/book/statements/undone.ofx", "d".repeat(64), true);
    await ins("h3", null, null, false);

    const r = await backfillImportedStatements(t.repos);
    expect(r.added).toBe(1);
    const rows = await t.repos.statementLibrary.listAll();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      archivedPath: "/book/statements/live.ofx",
      source: "import",
      periodMonth: "2025-04",
    });

    const again = await backfillImportedStatements(t.repos);
    expect(again.added).toBe(0);
    expect(await t.repos.statementLibrary.listAll()).toHaveLength(1);
  });
});
