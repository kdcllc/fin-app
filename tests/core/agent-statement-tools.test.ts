import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createStatementSearchTools,
  STATEMENT_SEARCH_PROMPT,
  rankChunks,
  statementEmbedKey,
  type AgentToolContext,
  type EmbedPort,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let acctA: number;
let acctB: number;
let fileA: number;
let fileB: number;

/** Query vector is always [1, 0]; chunk vectors are chosen to give known cosine orderings. */
const embed: EmbedPort = { embed: async (_m, inputs) => inputs.map(() => [1, 0]) };

function tool(model = "embed-x", port: EmbedPort = embed) {
  return createStatementSearchTools({ embed: port, model })[0];
}
function ctx(): AgentToolContext {
  return { repos: t.repos, today: "2026-03-15", sqlTool: null };
}

beforeEach(async () => {
  t = openTestDb();
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  const mk = async (name: string) =>
    (
      await t.repos.ledger.insertAccount({
        name,
        type: "ASSET",
        subtype: "bank",
        parent_id: root!.id,
      })
    ).id;
  acctA = await mk("Alpha Checking");
  acctB = await mk("Beta Savings");
  const add = async (accountId: number, month: string, sha: string) =>
    (
      await t.repos.statementLibrary.add({
        accountId,
        periodMonth: month,
        archivedPath: `/book/statements/${sha}.pdf`,
        sha256: sha.repeat(64).slice(0, 64),
        originalName: `${sha}.pdf`,
        source: "upload",
      })
    ).file.id;
  fileA = await add(acctA, "2025-01", "a");
  fileB = await add(acctB, "2025-06", "b");
  await t.repos.statementLibrary.replaceChunks(
    fileA,
    "embed-x",
    [
      { page: 1, ordinal: 0, text: "far away", embedding: Float32Array.from([0, 1]) },
      {
        page: 2,
        ordinal: 1,
        text: "  close\u0007 match\n\n text ",
        embedding: Float32Array.from([1, 0.1]),
      },
    ],
    2,
  );
  await t.repos.statementLibrary.replaceChunks(
    fileB,
    "embed-x",
    [{ page: 1, ordinal: 0, text: "x".repeat(2000), embedding: Float32Array.from([1, 0.5]) }],
    1,
  );
});
afterEach(() => t.close());

describe("search_statements", () => {
  it("ranks by cosine, with citation tokens and sanitized capped text", async () => {
    const r = await tool().run({ query: "q" }, ctx());
    if (!r.ok) throw new Error(r.error.message);
    const data = r.data as { notice: string; hits: Record<string, unknown>[] };
    expect(data.hits.map((h) => h.citation)).toEqual([
      `[statement:${fileA}#p2]`,
      `[statement:${fileB}#p1]`,
      `[statement:${fileA}#p1]`,
    ]);
    expect(data.hits[0].text).toBe("close match text");
    expect((data.hits[1].text as string).length).toBe(800);
    expect(data.hits[0]).toMatchObject({ account: "Alpha Checking", month: "2025-01", page: 2 });
    expect(data.notice).toMatch(/DATA/);
  });

  it("filters by account (name or id), month range and limit", async () => {
    const byName = await tool().run({ query: "q", account: "beta" }, ctx());
    expect(byName.ok && (byName.data as { hits: unknown[] }).hits).toHaveLength(1);
    const byId = await tool().run({ query: "q", account: String(acctA), limit: 1 }, ctx());
    expect(byId.ok && (byId.data as { hits: unknown[] }).hits).toHaveLength(1);
    const range = await tool().run(
      { query: "q", from_month: "2025-03", to_month: "2025-12" },
      ctx(),
    );
    expect(
      range.ok && (range.data as { hits: { month: string }[] }).hits.map((h) => h.month),
    ).toEqual(["2025-06"]);
  });

  it("excludes chunks indexed with another model", async () => {
    const r = await tool("other-model").run({ query: "q" }, ctx());
    expect(r).toMatchObject({ ok: false, error: { code: "not_indexed" } });
  });

  it("returns typed failures", async () => {
    expect(await tool("").run({ query: "q" }, ctx())).toMatchObject({
      ok: false,
      error: { code: "no_embed_model" },
    });
    expect(await tool().run({ query: "q", from_month: "2025-13" }, ctx())).toMatchObject({
      ok: false,
      error: { code: "bad_month" },
    });
    expect(await tool().run({ query: "q", account: "Nonexistent" }, ctx())).toMatchObject({
      ok: false,
      error: { code: "unknown_account" },
    });
    expect(await tool().run({ query: "q", to_month: "2024-01" }, ctx())).toMatchObject({
      ok: false,
      error: { code: "not_indexed" },
    });
    expect(await tool().run({ query: "" }, ctx())).toMatchObject({
      ok: false,
      error: { code: "bad_args" },
    });
  });

  it("tells the model to cite and to treat text as data", () => {
    expect(STATEMENT_SEARCH_PROMPT).toMatch(/\[statement:/);
    expect(STATEMENT_SEARCH_PROMPT).toMatch(/DATA/);
  });
});

describe("search_statements embed failure", () => {
  it("returns a typed embed_failed when the query embedding throws", async () => {
    t = openTestDb();
    const root = await t.repos.ledger.getSystemAccount("root_asset");
    const acct = (
      await t.repos.ledger.insertAccount({
        name: "Gamma Checking",
        type: "ASSET",
        subtype: "bank",
        parent_id: root!.id,
      })
    ).id;
    const id = (
      await t.repos.statementLibrary.add({
        accountId: acct,
        periodMonth: "2025-02",
        archivedPath: "/book/statements/g.pdf",
        sha256: "g".repeat(64),
        originalName: "g.pdf",
        source: "upload",
      })
    ).file.id;
    await t.repos.statementLibrary.replaceChunks(
      id,
      "embed-x",
      [{ page: 1, ordinal: 0, text: "some text", embedding: Float32Array.from([1, 0]) }],
      1,
    );
    const failing: EmbedPort = {
      embed: async () => {
        throw new Error("connection refused");
      },
    };
    const result = await tool("embed-x", failing).run({ query: "rent" }, ctx());
    expect(result).toMatchObject({ ok: false, error: { code: "embed_failed" } });
    expect(JSON.stringify(result)).toContain(
      "The embed model could not be reached: connection refused",
    );
  });
});

describe("search_statements account match", () => {
  it("matches an account name with a typo through the shared fuzzy score", async () => {
    const r = await tool().run({ query: "q", account: "Alpha Chekcing" }, ctx());
    if (!r.ok) throw new Error(r.error.message);
    const hits = (r.data as { hits: { account: string }[] }).hits;
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => h.account === "Alpha Checking")).toBe(true);
  });

  it("prefers the closer of two fuzzy matches and still rejects unrelated text", async () => {
    const r = await tool().run({ query: "q", account: "betta savings" }, ctx());
    if (!r.ok) throw new Error(r.error.message);
    expect((r.data as { hits: { account: string }[] }).hits.map((h) => h.account)).toEqual([
      "Beta Savings",
    ]);
    expect(await tool().run({ query: "q", account: "zzzzqq" }, ctx())).toMatchObject({
      ok: false,
      error: { code: "unknown_account" },
    });
  });
});

describe("search_statements embedding prefixes", () => {
  it("embeds the query with search_query: for nomic-embed-text and matches its own key", async () => {
    const seen: string[] = [];
    const port: EmbedPort = {
      embed: async (_m, inputs) => {
        seen.push(...inputs);
        return inputs.map(() => [1, 0]);
      },
    };
    const model = "nomic-embed-text";
    await t.repos.statementLibrary.replaceChunks(fileA, statementEmbedKey(model), [
      { page: 1, ordinal: 0, text: "rent", embedding: Float32Array.from([1, 0]) },
    ]);
    const r = await tool(model, port).run({ query: "rent due" }, ctx());
    expect(seen).toEqual(["search_query: rent due"]);
    expect(r.ok && (r.data as { hits: unknown[] }).hits).toHaveLength(1);
    // Chunks stored without the prefix scheme (plain model name) are not searched.
    await t.repos.statementLibrary.replaceChunks(fileA, model, [
      { page: 1, ordinal: 0, text: "rent", embedding: Float32Array.from([1, 0]) },
    ]);
    expect(await tool(model, port).run({ query: "rent" }, ctx())).toMatchObject({
      ok: false,
      error: { code: "not_indexed" },
    });
  });

  it("leaves the query plain for other models", async () => {
    const seen: string[] = [];
    const port: EmbedPort = {
      embed: async (_m, inputs) => {
        seen.push(...inputs);
        return inputs.map(() => [1, 0]);
      },
    };
    await tool("embed-x", port).run({ query: "rent due" }, ctx());
    expect(seen).toEqual(["rent due"]);
  });
});

describe("search_statements keyword pre-filter", () => {
  async function bigCorpus(): Promise<void> {
    const chunks = Array.from({ length: 70 }, (_, i) => ({
      page: 1,
      ordinal: i,
      text: i < 60 ? `ledger entry number ${i}` : `unrelated text ${i}`,
      // Angles spread over a quarter circle; the query vector is [1, 0].
      embedding: Float32Array.from([
        Math.cos((i / 70) * (Math.PI / 2)),
        Math.sin((i / 70) * (Math.PI / 2)),
      ]),
    }));
    await t.repos.statementLibrary.replaceChunks(fileB, "embed-x", chunks, 1);
  }

  it("ranks only the keyword matches when enough exist, and equals the brute-force top hits", async () => {
    await bigCorpus();
    const spy = vi.spyOn(t.repos.statementLibrary, "readChunks");
    const r = await tool().run({ query: "ledger", limit: 5 }, ctx());
    if (!r.ok) throw new Error(r.error.message);
    const hits = (r.data as { hits: { citation: string; text: string }[] }).hits;
    // One pre-filtered read, never the full corpus.
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]).toMatchObject({ query: '"ledger"' });
    const all = await t.repos.statementLibrary.chunks({ model: "embed-x" });
    const brute = rankChunks(Float32Array.from([1, 0]), all, 5).map(
      ({ chunk }) => `[statement:${chunk.fileId}#p${chunk.page}]:${chunk.text}`,
    );
    expect(hits.map((h) => `${h.citation}:${h.text}`)).toEqual(brute);
  });

  it("falls back to the whole corpus when the keywords match too little", async () => {
    await bigCorpus();
    const spy = vi.spyOn(t.repos.statementLibrary, "readChunks");
    const r = await tool().run({ query: "zzz nothing here" }, ctx());
    expect(r.ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1][1]).toBeUndefined();
  });
});

describe("search_statements corrupt embeddings", () => {
  it("skips one unreadable chunk, answers from the rest and reports the count", async () => {
    const [victim] = await t.db.select<{ id: number }>(
      "SELECT id FROM statement_chunks WHERE text = 'far away'",
    );
    await t.db.execute("UPDATE statement_chunks SET embedding = '@@@@' WHERE id = ?", [victim.id]);
    const r = await tool().run({ query: "q" }, ctx());
    if (!r.ok) throw new Error(r.error.message);
    const data = r.data as { hits: unknown[]; skipped_chunks?: number };
    expect(data.hits).toHaveLength(2);
    expect(data.skipped_chunks).toBe(1);
  });
});
