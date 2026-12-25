import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MultiCombobox } from "../src/components";
import {
  axisLabelSkip,
  buildExpenseChartOption,
  buildProfitLossChartOption,
} from "../src/pages/report-charts";

function readCss(file: string): string {
  return readFileSync(resolve(__dirname, "../src/styles", file), "utf8").replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );
}
const reconcileCss = readCss("pages/reconcile.css");
const componentsCss = readCss("components.css");
const reportsCss = readCss("pages/business-reports.css");
const settingsCss = readCss("pages/settings.css");
const businessSettingsCss = readCss("pages/business-settings.css");

/** Declarations of the first rule in `css` whose selector list contains `selector` exactly. */
function rule(css: string, selector: string): Record<string, string> {
  const re = /([^{}]+)\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css))) {
    if (
      m[1]
        .split(",")
        .map((x) => x.trim())
        .includes(selector)
    ) {
      const out: Record<string, string> = {};
      for (const d of m[2].split(";")) {
        const i = d.indexOf(":");
        if (i > 0) out[d.slice(0, i).trim()] = d.slice(i + 1).trim();
      }
      return out;
    }
  }
  return {};
}
const src = (file: string) => readFileSync(resolve(__dirname, "..", file), "utf8");

describe("R1 reconcile columns with a Check # column", () => {
  it("the table keeps a minimum width, so Memo and Amount are never cut and the frame scrolls", () => {
    const r = rule(reconcileCss, ".reconcile-candidates--check .ui-table");
    expect(r["min-width"]).toBe("45rem");
  });
  it("the page marks the frame and sizes Check # and Date to their content", () => {
    const page = src("src/pages/ReconcilePage.tsx");
    expect(page).toContain("reconcile-candidates--check");
    expect(page).toMatch(/id: "check",\s*header: "Check #",\s*width: "sm"/);
    expect(page).toMatch(/id: "payee",[\s\S]*?width: showCheck \? "fill" : "md"/);
    expect(page).toMatch(/id: "date",[\s\S]*?width: showCheck \? "md" : "lg"/);
  });
});

describe("R1 reconcile without a Check # column", () => {
  it("keeps a minimum width so Memo stays readable, and the check rule is later and wider", () => {
    expect(rule(reconcileCss, ".reconcile-candidates .ui-table")["min-width"]).toBe("45rem");
    expect(reconcileCss.indexOf(".reconcile-candidates .ui-table")).toBeLessThan(
      reconcileCss.indexOf(".reconcile-candidates--check .ui-table"),
    );
  });
});

describe("R1 Amount stays pinned", () => {
  const cell = ".reconcile-candidates th:last-child";
  const td = ".reconcile-candidates td:last-child";
  it("the last header and body cell stick to the right edge of the frame", () => {
    for (const sel of [cell, td]) {
      const r = rule(reconcileCss, sel);
      expect(r["position"]).toBe("sticky");
      expect(r["right"]).toBe("0");
    }
  });
  it("body cells keep the header above them and carry an opaque token background", () => {
    expect(rule(reconcileCss, td)["z-index"]).toBe("0");
    expect(rule(reconcileCss, td)["background"]).toBe("var(--color-surface)");
    expect(rule(reconcileCss, cell)["background"]).toBe("var(--color-surface-sunken)");
  });
  it("the pinned cell follows banding, hover and selection", () => {
    expect(
      rule(
        reconcileCss,
        ".reconcile-candidates .ui-table--zebra .ui-table__row:nth-child(even) td:last-child",
      )["background"],
    ).toBe("var(--color-row-band)");
    expect(
      rule(reconcileCss, ".reconcile-candidates .ui-table__row:hover td:last-child")["background"],
    ).toBe("var(--color-hover)");
    expect(
      rule(reconcileCss, ".reconcile-candidates .ui-table__row--selected td:last-child")[
        "background"
      ],
    ).toBe("var(--color-row-selected)");
  });
  it("a keyboard focus ring on the row is not hidden by the pinned cell", () => {
    expect(
      rule(reconcileCss, ".reconcile-candidates .ui-table__row:focus-visible td:last-child")[
        "box-shadow"
      ],
    ).toContain("--color-focus-ring");
  });
});

describe("R2 labelled multi-selects", () => {
  const html = (showLabel?: boolean) =>
    renderToStaticMarkup(
      createElement(MultiCombobox, {
        label: "Business accounts",
        options: [],
        selected: [],
        onChange: () => {},
        showLabel,
      }),
    );
  it("shows a visible label tied to the input when asked", () => {
    expect(html(true)).toMatch(/<label[^>]*for="([^"]+)"[^>]*>Business accounts<\/label>/);
    const id = /<label[^>]*for="([^"]+)"/.exec(html(true))![1];
    expect(html(true)).toContain(`id="${id}"`);
  });
  it("keeps today's look by default", () => {
    expect(html()).not.toContain("<label");
  });
  it("the business editor asks for the labels", () => {
    const editor = src("src/modules/business/pages/settings/BusinessEditor.tsx");
    expect(editor.match(/showLabel/g)?.length).toBe(2);
  });
});

describe("R3 tab labels never wrap", () => {
  const cases: Array<[string, string, string, string]> = [
    [
      "reports",
      reportsCss,
      ".business-reports .ui-tab",
      "src/modules/business/pages/BusinessReportsPage.tsx",
    ],
    [
      "business editor",
      businessSettingsCss,
      ".business-editor__tabs .ui-tab",
      "src/modules/business/pages/settings/BusinessEditor.tsx",
    ],
  ];
  it.each(cases)("%s tabs stay on one line and do not shrink", (_n, css, sel, file) => {
    const r = rule(css, sel);
    expect(r["white-space"]).toBe("nowrap");
    expect(r["flex-shrink"]).toBe("0");
    // The rule only works while the page carries the class it is scoped by.
    expect(src(file)).toContain(sel.split(" ")[0].slice(1));
  });
  it("settings tabs keep their rules and class", () => {
    expect(rule(settingsCss, ".settings-tabs .ui-tab")["flex-shrink"]).toBe("0");
    expect(rule(settingsCss, ".settings-tabs .ui-tab__button")["white-space"]).toBe("nowrap");
    expect(src("src/pages/SettingsPage.tsx")).toContain('className="settings-tabs"');
  });
  it("the shell's own page tabs are not covered", () => {
    expect(componentsCss).not.toContain("white-space: nowrap;\n}\n\n.ui-tabs");
    expect(componentsCss).not.toContain('aria-label="Open pages"');
  });
});

describe("R4 expense chart category labels", () => {
  const bars = [{ label: "Expenses:Insurance: Liability, Property", total_cents: 600_000 }];
  const width = (w?: number) =>
    (buildExpenseChartOption(bars, "light", w).yAxis as { axisLabel: { width: number } }).axisLabel
      .width;
  it("use about a third of the chart width", () => {
    expect(width(1500)).toBe(500);
  });
  it("keep a colon that is part of the account name", () => {
    expect((buildExpenseChartOption(bars, "light", 1500).yAxis as { data: string[] }).data).toEqual(
      ["Insurance: Liability, Property"],
    );
  });
  it("never go below 150 px", () => {
    expect(width(300)).toBe(150);
  });
  it("keeps the full name in the tooltip data", () => {
    const s = buildExpenseChartOption(bars, "light", 1500).series as Array<{
      data: Array<{ name: string }>;
    }>;
    expect(s[0].data[0].name).toBe("Expenses:Insurance: Liability, Property");
  });
});

describe("R5 evenly spaced axis labels", () => {
  it("skip is 1 when everything fits and grows evenly otherwise", () => {
    expect(axisLabelSkip(7, 6, 2000)).toBe(1);
    expect(axisLabelSkip(7, 6, 400)).toBe(2);
    expect(axisLabelSkip(7, 6, 200)).toBe(3);
  });
  it("hides every second tick, never an irregular choice", () => {
    const bars = [{ label: "A", total_cents: 500_000 }];
    const x = buildExpenseChartOption(bars, "light", 500).xAxis as {
      axisLabel: { formatter: (v: number) => string };
    };
    const shown = [0, 100_000, 200_000, 300_000, 400_000, 500_000]
      .map((v) => x.axisLabel.formatter(v))
      .map((t) => t !== "");
    expect(shown).toEqual([true, false, true, false, true, false]);
  });
  it("the profit chart axis shows every tick", () => {
    const y = buildProfitLossChartOption(
      [{ month: "2020-01", income_cents: 600_000, expense_cents: 0, profit_cents: 0 }],
      "light",
    ).yAxis as { axisLabel: { formatter: (v: number) => string } };
    expect(y.axisLabel.formatter(100_000)).toBe("$1,000");
  });
});

describe("R6 business settings page", () => {
  it("the subtitle names what is there", () => {
    expect(src("src/modules/business/pages/BusinessSettingsPage.tsx")).toContain(
      "Profile, taxes, accounts, invoices, email and late fees",
    );
  });
  it("the list of businesses has no left indent", () => {
    const r = rule(settingsCss, ".settings-radio-options");
    expect(r["padding"]).toBe("0");
    expect(r["margin"]).toBe("0");
  });
  it("the editor tab row can scroll or wrap without clipping labels", () => {
    expect(rule(businessSettingsCss, ".business-editor__tabs")["flex-wrap"]).toBe("wrap");
  });
});

describe("R7 tax tab", () => {
  it("line descriptions use the table's text size", () => {
    const r = rule(reportsCss, ".business-reports__tax-table [data-line-toggle]");
    expect(r["font-size"]).toBe("inherit");
  });
  it("the first picker in a cell lines up with the column heading", () => {
    const r = rule(
      reportsCss,
      ".business-reports__tax-table td > .business-reports__tax-actions:first-child",
    );
    expect(r["margin-inline-start"]).toBe("0");
  });
});
