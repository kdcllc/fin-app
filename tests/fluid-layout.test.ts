import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const PAGES: Array<[string, string]> = [
  ["payments", ".payments-page"],
  ["entities", ".entity-management-page"],
  ["reports", ".reports-page"],
  ["dashboard", ".dashboard-page"],
  ["statements", ".statements-page"],
  ["proposals", ".proposals-page"],
  ["quickbooks", ".quickbooks-page"],
  ["import", ".import-page"],
  ["import", ".import-hub"],
];

function rootRule(file: string, selector: string): string {
  const css = readFileSync(`src/styles/pages/${file}.css`, "utf8");
  const start = css.indexOf(`${selector} {`);
  expect(start, `${selector} rule in ${file}.css`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
}

describe("fluid page layout", () => {
  it.each([...PAGES, ["chat", ".chat-page"]])(
    "%s page root fills the width with no max-width",
    (file, selector) => {
      const rule = rootRule(file, selector);
      expect(rule).toMatch(/min-width:\s*0;/);
      expect(rule).toMatch(/width:\s*100%;/);
      expect(rule).not.toMatch(/max-width/);
    },
  );

  it.each([["gnucash", ".gnucash-import-panel"]])(
    "%s %s (no page of its own any more) fills the width with no max-width",
    (file, selector) => {
      const rule = rootRule(file, selector);
      expect(rule).toMatch(/min-width:\s*0;/);
      expect(rule).toMatch(/width:\s*100%;/);
      expect(rule).not.toMatch(/max-width/);
    },
  );

  it.each(PAGES)("%s page caps subtitle and empty-state prose", (file, selector) => {
    const css = readFileSync(`src/styles/pages/${file}.css`, "utf8");
    for (const part of ["ui-page-header__subtitle", "ui-empty-state__description"]) {
      const re = new RegExp(
        `${selector.replace(".", "\\.")} \\.${part}[^{]*\\{[^}]*max-inline-size:`,
      );
      expect(css, `${file}.css ${part} cap`).toMatch(re);
    }
  });

  it("chat page caps the welcome lead and muted prose", () => {
    const css = readFileSync("src/styles/pages/chat.css", "utf8");
    for (const part of [".chat-welcome-lead", ".chat-muted"]) {
      const re = new RegExp(`${part.replace(".", "\\.")}\\s*\\{[^}]*max-inline-size:`);
      expect(css, `chat.css ${part} cap`).toMatch(re);
    }
  });

  it("settings keeps its readable column beside the section list", () => {
    const css = readFileSync("src/styles/pages/settings.css", "utf8");
    // 80rem = a section list of at most 14rem plus a panel of about 64rem.
    expect(css).toContain("max-width: 80rem");
    expect(css).toContain("grid-template-columns: minmax(11rem, 14rem) minmax(0, 1fr)");
  });
});
