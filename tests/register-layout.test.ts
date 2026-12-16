import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RegisterGrid } from "../src/pages/register/RegisterGrid";

const css = readFileSync(resolve(__dirname, "../src/styles/pages/register.css"), "utf8").replace(
  /\/\*[\s\S]*?\*\//g,
  "",
);

/** Declarations of the first rule whose selector list contains `selector` exactly. */
function rule(selector: string): Record<string, string> {
  const re = /([^{}]+)\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css))) {
    const sels = m[1].split(",").map((x) => x.trim());
    if (sels.includes(selector)) {
      const out: Record<string, string> = {};
      for (const d of m[2].split(";")) {
        const i = d.indexOf(":");
        if (i > 0) out[d.slice(0, i).trim()] = d.slice(i + 1).trim();
      }
      return out;
    }
  }
  throw new Error(`no rule for ${selector}`);
}

const rem = (v: string) => parseFloat(v.replace("rem", ""));

describe("register layout", () => {
  const html = renderToStaticMarkup(
    createElement(RegisterGrid, {
      rows: [],
      accountType: "BANK",
      accountSubtype: null,
      selectedId: null,
      editingId: null,
      editNode: null,
      entryNode: null,
      payeesById: new Map(),
      today: "2020-01-01",
      toggleBusy: false,
      onSelect: () => {},
      onEdit: () => {},
      onToggleR: () => {},
    } as never),
  );

  it("renders a colgroup with one col per header column", () => {
    const cols = html.match(/<col /g)?.length ?? 0;
    const heads = html.match(/<th /g)?.length ?? 0;
    expect(cols).toBe(8);
    expect(cols).toBe(heads);
    for (const name of ["date", "description", "memo", "transfer", "r", "amount", "balance"]) {
      expect(html).toContain(`register-col--${name}`);
    }
  });

  it("uses a fixed table layout with a min-width equal to the column sum", () => {
    const grid = rule(".register-grid");
    expect(grid["table-layout"]).toBe("fixed");
    const widths = {
      date: rem(rule(".register-col--date").width),
      description: rem(rule(".register-col--description").width),
      memo: rem(rule(".register-col--memo").width),
      transfer: rem(rule(".register-col--transfer").width),
      r: rem(rule(".register-col--r").width),
      amount: rem(rule(".register-col--amount").width),
      balance: rem(rule(".register-col--balance").width),
    };
    const sum =
      widths.date +
      widths.description +
      widths.memo +
      widths.transfer +
      widths.r +
      2 * widths.amount +
      widths.balance;
    expect(rem(grid["min-width"])).toBeGreaterThanOrEqual(sum);
    expect(rem(grid["min-width"])).toBeLessThanOrEqual(sum + 1);
  });

  it("entry-row controls are width 100% with no min-width above the narrowest column", () => {
    const entry = rule(".register-entry .ui-input");
    expect(entry.width).toBe("100%");
    expect(rule(".register-entry .ui-date-input").width).toBe("100%");
    const narrowest = Math.min(
      rem(rule(".register-col--r").width),
      rem(rule(".register-col--amount").width),
    );
    for (const sel of [
      ".register-entry .ui-input",
      ".register-entry .ui-date-input",
      ".register-entry .register-amount .ui-input",
    ]) {
      const min = rule(sel)["min-width"];
      if (min !== undefined) expect(rem(min) || 0).toBeLessThanOrEqual(narrowest);
    }
  });

  it("keeps the R column wide enough for its toggle button", () => {
    // jsdom has no layout, so compute the button's rendered width from the CSS that sizes it:
    // max(min-width, sm padding x2 + one monospace glyph (0.6em at --text-sm) + 1px border x2),
    // plus the widest cell padding on both sides.
    const tokens = readFileSync(resolve(__dirname, "../src/styles/tokens.css"), "utf8");
    const components = readFileSync(resolve(__dirname, "../src/styles/components.css"), "utf8");
    const tokenRems = (name: string) =>
      [...tokens.matchAll(new RegExp(`${name}:\\s*([\\d.]+)rem`, "g"))].map((m) => Number(m[1]));
    const space3 = tokenRems("--space-3")[0];
    const textSm = tokenRems("--text-sm")[0];
    const cellPadX = Math.max(...tokenRems("--cell-padding-x"));
    expect(components).toMatch(/\.ui-button--sm\s*\{[^}]*padding:\s*0 var\(--space-3\)/);
    expect(rule(".register-r-button")["font-family"]).toBe("var(--font-mono)");
    const minWidth = rem(rule(".register-r-button")["min-width"]);
    const border = 2 / 16;
    const buttonWidth = Math.max(minWidth, 2 * space3 + 0.6 * textSm + border);
    const required = buttonWidth + 2 * cellPadX;
    expect(rem(rule(".register-col--r").width)).toBeGreaterThanOrEqual(required);
  });

  it("keeps display rows on one line so long memos are cut with an ellipsis", () => {
    const display = rule(".register-row:not(.register-entry) td");
    expect(display["white-space"]).toBe("nowrap");
    expect(display["text-overflow"]).toBe("ellipsis");
  });

  it("does not clip combobox lists in entry rows", () => {
    expect(rule(".register-grid td").overflow).toBeUndefined();
    expect(rule(".register-row:not(.register-entry) td").overflow).toBe("hidden");
    expect(css).not.toContain("register-combobox");
  });

  it("adds a Check # column and widens the table by exactly that column", () => {
    const withCheck = renderToStaticMarkup(
      createElement(RegisterGrid, {
        rows: [],
        accountType: "ASSET",
        accountSubtype: "bank",
        showCheck: true,
        selectedId: null,
        editingId: null,
        editNode: null,
        entryNode: null,
        payeesById: new Map(),
        today: "2020-01-01",
        toggleBusy: false,
        onSelect: () => {},
        onEdit: () => {},
        onToggleR: () => {},
      } as never),
    );
    expect(withCheck.match(/<col /g)?.length).toBe(9);
    expect(withCheck.match(/<th /g)?.length).toBe(9);
    expect(withCheck).toContain("register-col--check");
    expect(withCheck).toContain("register-grid--check");
    const base = rem(rule(".register-grid")["min-width"]);
    expect(rem(rule(".register-grid--check")["min-width"])).toBeCloseTo(
      base + rem(rule(".register-col--check").width),
      5,
    );
  });
});
