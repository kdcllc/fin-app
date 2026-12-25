import { describe, expect, it } from "vitest";
import { HELP_TOPICS, HELP_TOPIC_IDS, searchHelp, type HelpTopic } from "../../src/help";
import { blockText } from "../../src/help/search";
import { BUILT_IN_MODULES } from "../../src/modules/built-in";
import { PAGES } from "../../src/shell/pages";

const pageIds = new Set<string>([
  ...PAGES.map((p) => p.id),
  ...BUILT_IN_MODULES.flatMap((m) => (m.pages ?? []).map((p) => p.id)),
]);

const fullText = (t: HelpTopic): string =>
  [t.title, t.summary, ...t.keywords, ...t.body.map(blockText)].join("\n");

describe("help content", () => {
  it("has exactly one topic for every id", () => {
    for (const id of HELP_TOPIC_IDS) {
      expect(HELP_TOPICS.filter((t) => t.id === id)).toHaveLength(1);
    }
    expect(HELP_TOPICS).toHaveLength(HELP_TOPIC_IDS.length);
  });

  it.each(HELP_TOPICS.map((t) => [t.id, t] as const))("%s is complete", (_id, t) => {
    expect(t.title.trim()).not.toBe("");
    expect(t.summary.trim()).not.toBe("");
    expect(t.keywords.length).toBeGreaterThanOrEqual(4);
    expect(t.body.length).toBeGreaterThanOrEqual(3);
    expect(t.related.length).toBeGreaterThanOrEqual(1);
    expect(t.related.length).toBeLessThanOrEqual(4);
    expect(t.related).not.toContain(t.id);
    for (const r of t.related) expect(HELP_TOPIC_IDS).toContain(r);
    if (t.page !== undefined) expect(pageIds.has(t.page.id)).toBe(true);
    for (const p of t.pages ?? []) expect(pageIds.has(p.id)).toBe(true);
  });

  it("is still being written nowhere", () => {
    for (const t of HELP_TOPICS) expect(fullText(t)).not.toMatch(/being written/i);
  });

  it("has no dollar sign, banned words or web links", () => {
    for (const t of HELP_TOPICS) {
      const text = fullText(t);
      expect(text, t.id).not.toContain("$");
      expect(text, t.id).not.toMatch(/\b(simply|just|easy|easily)\b/i);
      expect(text, t.id).not.toMatch(/https?:|www\./i);
    }
  });

  it("names a web address only as ollama.com/download", () => {
    for (const t of HELP_TOPICS) {
      const hits = fullText(t).match(/\b[a-z0-9-]+\.(com|org|net|io)\b[^\s]*/gi) ?? [];
      for (const hit of hits) expect(hit).toMatch(/^ollama\.com\/download/);
    }
  });

  it("keeps the statement topic as the way to the PDF and CSV topics", () => {
    const related = HELP_TOPICS.find((t) => t.id === "import-statement")?.related ?? [];
    expect(related).toContain("import-statement-pdf");
    expect(related).toContain("import-statement-csv");
  });

  it("does not point business-start at a page that needs a business", () => {
    const page = HELP_TOPICS.find((t) => t.id === "business-start")?.page;
    expect(page?.id).toBe("settings");
  });

  it("covers the business category rules", () => {
    const text = fullText(HELP_TOPICS.find((t) => t.id === "business-categories")!);
    for (const word of ["Automatic", "Always", "Never business", "split", "past years"]) {
      expect(text.toLowerCase()).toContain(word.toLowerCase());
    }
  });

  it("sends every import topic to the one Import page", () => {
    const importTopics = HELP_TOPICS.filter((t) => t.section === "Import");
    for (const t of importTopics) {
      if (t.page !== undefined) expect(t.page).toEqual({ id: "import", label: "Import" });
      const text = fullText(t);
      expect(text).not.toMatch(/Open \*\*(Statements|GnuCash|QuickBooks)\*\*/);
      expect(text).not.toMatch(/GnuCash page|Choose statement file|Choose workbook/);
    }
  });

  it("says the overview's every file type uses Import and where GnuCash setup lives", () => {
    const overview = HELP_TOPICS.find((t) => t.id === "import-overview")!;
    const list = overview.body.find((b) => b.kind === "list");
    const items = list?.kind === "list" ? list.items : [];
    for (const kind of ["statement", "workbook", "QuickBooks", "GnuCash"]) {
      const item = items.find((line) => line.includes(kind));
      expect(item, kind).toContain("use **Import**");
    }
    expect(items.join("\n")).toContain("in Settings, on the **GnuCash** tab");
    expect(
      items.some((line) => line.startsWith("Past invoices") && line.includes("**Invoices**")),
    ).toBe(true);
  });

  it("says the tax topic is not tax advice", () => {
    const text = fullText(HELP_TOPICS.find((t) => t.id === "business-tax")!);
    expect(text).toMatch(/not tax advice/i);
  });

  it.each([
    ["how do I import a bank statement", "import-statement"],
    ["upload csv from bank", "import-statement-csv"],
    ["scanned pdf statement", "import-statement-pdf"],
    ["move from quickbooks", "import-quickbooks"],
    ["gnucash", "import-gnucash"],
    ["excel spreadsheet", "import-spreadsheet"],
    ["undo import", "import-fix"],
    ["credit card statement", "import-statement"],
    ["I imported the same file twice", "import-fix"],
    ["is my data private", "ask-setup"],
    ["mark category as business", "business-categories"],
    ["backup", "backup-shared"],
    ["ollama model", "ask-setup"],
  ])("finds the right topic for %j", (query, id) => {
    const top = searchHelp(query, 3).map((t) => t.id);
    expect(top).toContain(id);
  });
});
