import { describe, expect, it, vi } from "vitest";
import { HELP_TOPICS, HELP_TOPIC_IDS, helpTopic, searchHelp } from "../../src/help";

const ids = (q: string, limit?: number) => searchHelp(q, limit).map((t) => t.id);

describe("help library", () => {
  it("has one topic per id, in section order", () => {
    expect(HELP_TOPICS.map((t) => t.id)).toEqual([...HELP_TOPIC_IDS]);
    expect(HELP_TOPICS).toHaveLength(34);
    expect(helpTopic("register").title).toBe("The register");
    const order = ["Start", "Import", "Books", "Business", "Ask"];
    const seq = HELP_TOPICS.map((t) => order.indexOf(t.section));
    expect(seq).toEqual([...seq].sort((a, b) => a - b));
  });

  it("only relates to existing topics", () => {
    for (const t of HELP_TOPICS) for (const r of t.related) expect(HELP_TOPIC_IDS).toContain(r);
  });
});

describe("searchHelp", () => {
  it("returns every topic for a blank query", () => {
    expect(ids("")).toEqual([...HELP_TOPIC_IDS]);
    expect(ids("   ")).toHaveLength(HELP_TOPIC_IDS.length);
  });

  it("ignores case and accents", () => {
    expect(ids("RÉGISTER")[0]).toBe("register");
    expect(ids("register")).toEqual(ids("Régister"));
  });

  it("matches word prefixes", () => {
    expect(ids("reconc")).toContain("reconcile");
    expect(ids("conc")).not.toContain("reconcile");
  });

  it("ranks title and keyword matches before summary and body matches", () => {
    const result = ids("tax");
    expect(result[0]).toBe("business-tax");
    // a keyword-only match ("line" is a keyword of business-tax) outranks a summary-only one
    expect(ids("txf")[0]).toBe("business-tax");
    const title = ids("backups")[0];
    expect(title).toBe("backup-shared");
  });

  it("requires every word and ignores common words", () => {
    expect(ids("how do I import a pdf")[0]).toBe("import-statement-pdf");
    expect(ids("import pdf")).toEqual(ids("how do i import a pdf"));
  });

  it("HELP-B8: contractions typed without an apostrophe are common words too", () => {
    for (const word of [
      "wont",
      "wouldnt",
      "couldnt",
      "shouldnt",
      "youre",
      "youve",
      "werent",
      "wasnt",
      "arent",
      "hasnt",
      "havent",
    ]) {
      expect(ids(`${word} import pdf`), word).toEqual(ids("import pdf"));
      // With the apostrophe the same word was already ignored.
    }
    expect(ids("it wont import my pdf")[0]).toBe("import-statement-pdf");
    expect(ids("it won't import my pdf")).toEqual(ids("it wont import my pdf"));
  });

  it("E20: the investments import has its own topic, found by its words", () => {
    const topic = helpTopic("import-investments");
    expect(topic.title).toBe("Import investments from a brokerage");
    expect(topic.related).toContain("investments");
    expect(ids("keep both duplicate brokerage")[0]).toBe("import-investments");
    expect(ids("amount excludes fees")).toContain("import-investments");
    expect(helpTopic("investments").related).toContain("import-investments");
  });

  it("keeps common words when nothing else is left", () => {
    expect(ids("how")).toContain("accounts-and-categories");
    expect(ids("how to")).toContain("accounts-and-categories");
    expect(ids("how to")).not.toContain("reports");
  });

  it("falls back to any-word matches when no topic has every word", () => {
    const result = ids("register zzzunknown");
    expect(result).toContain("register");
    expect(ids("zzzunknown")).toEqual([]);
    // topics with more matched words come first
    expect(ids("invoice pdf zzzunknown").slice(0, 1)).toEqual(ids("invoice pdf").slice(0, 1));
  });

  it("limits the result count", () => {
    expect(ids("", 3)).toHaveLength(3);
    expect(ids("import", 2)).toHaveLength(2);
    expect(ids("import").length).toBeGreaterThan(2);
  });
});

/** Runs the search over controlled topics (fresh module, so the index is rebuilt). */
async function searchWith(
  topics: Record<
    string,
    Partial<{ title: string; summary: string; keywords: string[]; body: string }>
  >,
  query: string,
): Promise<string[]> {
  const list = Object.entries(topics).map(([id, t]) => ({
    id,
    title: t.title ?? "Plain",
    section: "Start",
    summary: t.summary ?? "Plain",
    keywords: t.keywords ?? [],
    body: [{ kind: "text", text: t.body ?? "Plain" }],
    related: [],
  }));
  vi.resetModules();
  vi.doMock("../../src/help/topics", () => ({ HELP_TOPICS: list }));
  try {
    const mod = await import("../../src/help/search");
    return mod.searchHelp(query).map((t) => t.id);
  } finally {
    vi.doUnmock("../../src/help/topics");
    vi.resetModules();
  }
}

describe("searchHelp ranking and words", () => {
  it("ranks a title match over keyword, summary and body matches, whatever the list order", async () => {
    const result = await searchWith(
      {
        inBody: { body: "zeta here" },
        inSummary: { summary: "zeta here" },
        inKeyword: { keywords: ["zeta"] },
        inTitle: { title: "Zeta page" },
      },
      "zeta",
    );
    expect(result).toEqual(["inTitle", "inKeyword", "inSummary", "inBody"]);
  });

  it("drops the apostrophe in contractions instead of leaving one-letter words", async () => {
    const topics = {
      register: { title: "The register", summary: "Also reconcile things" },
      reconcile: { title: "Reconcile an account" },
    };
    expect((await searchWith(topics, "Why can't I reconcile?"))[0]).toBe("reconcile");
    expect((await searchWith(topics, "why can\u2019t i reconcile"))[0]).toBe("reconcile");
    expect(ids("I don't see my payee")).not.toHaveLength(HELP_TOPIC_IDS.length);
  });

  it("returns nothing for a non-blank query without words", () => {
    expect(ids("???")).toEqual([]);
    expect(ids("Привет")).toEqual([]);
    expect(ids("")).toHaveLength(HELP_TOPIC_IDS.length);
  });
});
