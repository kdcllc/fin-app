import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CHART_TOKEN_SOURCES,
  PDF_EXPORT_BACKGROUND,
  buildChartOption,
  buildExpenseChartOption,
  buildProfitLossChartOption,
  topExpenseBars,
  chartThemeTokens,
  formatReportDollars,
  type ChartTheme,
} from "../src/pages/report-charts";
import type { ReportRow } from "../src/core";

const SAMPLE_ROWS: ReportRow[] = [
  {
    groupKey: 1,
    groupLabel: "Utilities",
    periodKey: "",
    total_cents: 12_345,
    count: 2,
  },
  {
    groupKey: 2,
    groupLabel: "Groceries",
    periodKey: "",
    total_cents: 5_000,
    count: 1,
  },
];

describe("formatReportDollars", () => {
  it("maps integer cents to a dollar string", () => {
    expect(formatReportDollars(12_345)).toBe("$123.45");
    expect(formatReportDollars(-12_345)).toBe("-$123.45");
    expect(formatReportDollars(0)).toBe("$0.00");
  });
});

describe("buildChartOption", () => {
  it("uses different theme tokens for light and dark", () => {
    const light = buildChartOption(SAMPLE_ROWS, { dimension: "category", grain: "all" }, "light");
    const dark = buildChartOption(SAMPLE_ROWS, { dimension: "category", grain: "all" }, "dark");

    expect(light.backgroundColor).toBe(chartThemeTokens("light").background);
    expect(dark.backgroundColor).toBe(chartThemeTokens("dark").background);
    expect(light.backgroundColor).not.toBe(dark.backgroundColor);
    expect(light.textStyle).toEqual({ color: chartThemeTokens("light").text });
    expect(dark.textStyle).toEqual({ color: chartThemeTokens("dark").text });
  });

  it("keeps series values as integer cents for category breakdown", () => {
    const option = buildChartOption(SAMPLE_ROWS, { dimension: "category", grain: "all" }, "light");
    const series = option.series as Array<{ data: Array<{ value: number }> }>;
    expect(series[0].data[0].value).toBe(12_345);
    expect(series[0].data[1].value).toBe(5_000);
  });

  it("formats tooltip values as dollar strings", () => {
    const option = buildChartOption(SAMPLE_ROWS, { dimension: "payee", grain: "all" }, "light");
    const formatter = (option.tooltip as { valueFormatter: (value: number) => string })
      .valueFormatter;
    expect(formatter(12_345)).toBe("$123.45");
  });

  it.each([
    { dimension: "payee" as const, grain: "all" as const },
    { dimension: "total" as const, grain: "month" as const },
    { dimension: "total" as const, grain: "year" as const },
  ])("formats y-axis labels as dollar strings for $dimension/$grain", ({ dimension, grain }) => {
    const option = buildChartOption(SAMPLE_ROWS, { dimension, grain }, "light");
    const yAxis = option.yAxis as { axisLabel: { formatter: (value: number) => string } };
    expect(yAxis.axisLabel.formatter(12_345)).toBe("$123.45");
  });
});

const TOKENS_CSS = fs.readFileSync(path.join(__dirname, "../src/styles/tokens.css"), "utf8");

/** Token declarations of the block that starts with `selector` (first match). */
function tokenBlock(selector: string): Map<string, string> {
  const start = TOKENS_CSS.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`tokens.css has no ${selector} block`);
  const end = TOKENS_CSS.indexOf("\n}", start);
  const block = TOKENS_CSS.slice(start, end);
  const out = new Map<string, string>();
  for (const match of block.matchAll(/(--[\w-]+):\s*([^;]+);/g)) out.set(match[1], match[2].trim());
  return out;
}

const THEME_BLOCKS: Record<ChartTheme, Map<string, string>> = {
  light: tokenBlock(":root"),
  dark: tokenBlock('[data-theme="dark"]'),
};

describe("chart colour constants mirror tokens", () => {
  it.each(["light", "dark"] as const)("mirror tokens.css values in the %s theme", (theme) => {
    const tokens = chartThemeTokens(theme);
    const block = THEME_BLOCKS[theme];
    for (const key of ["background", "text", "muted", "axis", "splitLine"] as const) {
      const token = CHART_TOKEN_SOURCES[key];
      expect(block.get(token), `${theme} ${key} -> ${token}`).toBeDefined();
      expect(tokens[key].toLowerCase(), `${theme} ${key} -> ${token}`).toBe(
        block.get(token)!.toLowerCase(),
      );
    }
    expect(tokens.series).toHaveLength(CHART_TOKEN_SOURCES.series.length);
    CHART_TOKEN_SOURCES.series.forEach((token, index) => {
      expect(tokens.series[index].toLowerCase(), `${theme} series[${index}] -> ${token}`).toBe(
        block.get(token)!.toLowerCase(),
      );
    });
  });

  it("mirrors the light --color-surface token in the PDF export background", () => {
    expect(PDF_EXPORT_BACKGROUND.toLowerCase()).toBe(THEME_BLOCKS.light.get("--color-surface"));
  });

  it("gives each theme its own distinct series list used as the chart colour option", () => {
    const light = chartThemeTokens("light").series;
    const dark = chartThemeTokens("dark").series;
    expect(light.length).toBeGreaterThanOrEqual(5);
    expect(new Set(light).size).toBe(light.length);
    expect(light).not.toEqual(dark);
    expect(
      buildChartOption(SAMPLE_ROWS, { dimension: "category", grain: "all" }, "dark").color,
    ).toEqual(dark);
  });
});

describe("business chart options", () => {
  const month = (m: string, income: number, expense: number) => ({
    month: m,
    income_cents: income,
    expense_cents: expense,
    profit_cents: income - expense,
  });

  it("draws income and expenses as bars and profit as a line, in integer cents", () => {
    const months = [month("2026-01", 10_000, 2_500), month("2026-02", 0, 4_000)];
    const option = buildProfitLossChartOption(months, "light");
    const series = option.series as Array<{ type: string; name: string; data: number[] }>;
    expect(series.map((s) => [s.name, s.type])).toEqual([
      ["Income", "bar"],
      ["Expenses", "bar"],
      ["Profit", "line"],
    ]);
    expect(series[0].data).toEqual([10_000, 0]);
    expect(series[1].data).toEqual([2_500, 4_000]);
    expect(series[2].data).toEqual([7_500, -4_000]);
  });

  it("makes the series differ by more than colour", () => {
    const option = buildProfitLossChartOption([month("2026-01", 1, 1)], "light");
    const series = option.series as Array<{
      itemStyle?: { decal?: { symbol?: string } };
      symbol?: string;
      lineStyle?: { type?: string };
    }>;
    expect(series[1].itemStyle?.decal?.symbol).toBe("rect");
    expect(series[2].symbol).toBe("diamond");
    expect(series[2].lineStyle?.type).toBe("dashed");
    expect((option.aria as { decal?: { show?: boolean } }).decal?.show).toBe(true);
  });

  it("keeps the month labels off the zero line so negative profit stays readable", () => {
    const option = buildProfitLossChartOption([month("2026-01", 0, 5_000)], "dark");
    const x = option.xAxis as { axisLine: { onZero: boolean } };
    expect(x.axisLine.onZero).toBe(false);
    const profit = (option.series as Array<{ markLine?: { data: Array<{ yAxis: number }> } }>)[2];
    expect(profit.markLine?.data).toEqual([{ yAxis: 0 }]);
    const y = option.yAxis as { axisLabel: { formatter: (v: number) => string } };
    // R3: whole-dollar ticks carry no cents.
    expect(y.axisLabel.formatter(-5_000)).toBe("-$50");
  });

  it("builds twelve all-zero months without error", () => {
    const zero = Array.from({ length: 12 }, (_, i) =>
      month(`2026-${String(i + 1).padStart(2, "0")}`, 0, 0),
    );
    const series = buildProfitLossChartOption(zero, "light").series as Array<{ data: number[] }>;
    for (const s of series) expect(s.data).toEqual(new Array(12).fill(0));
  });

  it("never puts axis ticks at fractions of a cent, and keeps dollar ticks from overlapping", () => {
    const profit = buildProfitLossChartOption([month("2026-01", 0, 0)], "light");
    const expense = buildExpenseChartOption([{ label: "A", total_cents: 0 }], "light");
    for (const axis of [profit.yAxis, expense.xAxis] as Array<{
      minInterval: number;
      axisLabel: { hideOverlap: boolean };
    }>) {
      expect(axis.minInterval).toBe(1);
      expect(axis.axisLabel.hideOverlap).toBe(true);
    }
  });

  it("writes bar amounts and tooltips with separators and cents, and whole-dollar ticks without cents", () => {
    const months = [month("2026-01", 540_000, 100_000)];
    const profit = buildProfitLossChartOption(months, "light");
    const tip = (profit.tooltip as { valueFormatter: (v: number) => string }).valueFormatter;
    expect(tip(540_000)).toBe("$5,400.00");
    expect(tip(-125_000)).toBe("-$1,250.00");
    const y = profit.yAxis as {
      interval: number;
      axisLabel: { formatter: (v: number) => string };
    };
    expect(y.interval % 100).toBe(0);
    expect(y.axisLabel.formatter(100_000)).toBe("$1,000");
    expect(y.axisLabel.formatter(-100_000)).toBe("-$1,000");

    const expense = buildExpenseChartOption([{ label: "A:B", total_cents: 540_000 }], "light");
    const series = (
      expense.series as Array<{ label: { formatter: (p: { value: number }) => string } }>
    )[0];
    expect(series.label.formatter({ value: 540_000 })).toBe("$5,400.00");
    const x = expense.xAxis as { axisLabel: { formatter: (v: number) => string } };
    expect(x.axisLabel.formatter(300_000)).toBe("$3,000");
  });

  it("keeps cents on the ticks when the step is not a whole number of dollars", () => {
    const profit = buildProfitLossChartOption([month("2026-01", 150, 0)], "light");
    const y = profit.yAxis as { interval: number; axisLabel: { formatter: (v: number) => string } };
    expect(y.interval % 100).not.toBe(0);
    expect(y.axisLabel.formatter(50)).toBe("$0.50");
  });

  it("starts and ends the axis on a multiple of the tick step, so zero is a tick and no label is rounded", () => {
    for (const [income, expense] of [
      [100_000, 320_000],
      [0, 335],
      [0, 0],
    ]) {
      const option = buildProfitLossChartOption([month("2026-01", income, expense)], "light");
      const y = option.yAxis as { interval: number; min: number; max: number };
      expect(Math.abs(y.min % y.interval)).toBe(0);
      expect(y.max % y.interval).toBe(0);
      expect(y.min).toBeLessThanOrEqual(income - expense);
      expect(y.max).toBeGreaterThan(0);
    }
  });

  it("leaves the personal charts as they were", () => {
    const option = buildChartOption(
      [{ groupLabel: "A", periodKey: "2026-01", total_cents: 540_000 } as never],
      { dimension: "payee", grain: "all" },
      "light",
    );
    const tip = (option.tooltip as { valueFormatter: (v: number) => string }).valueFormatter;
    expect(tip(540_000)).toBe("$5400.00");
    const y = option.yAxis as { axisLabel: { formatter: (v: number) => string } };
    expect(y.axisLabel.formatter(540_000)).toBe("$5400.00");
  });

  it("leaves room on the right of the expense bars for the amount label", () => {
    const option = buildExpenseChartOption([{ label: "A", total_cents: 23_962_900 }], "light");
    expect((option.grid as { right: number }).right).toBe(80);
  });

  it("themes the options from the tokens", () => {
    const light = buildProfitLossChartOption([], "light");
    const dark = buildProfitLossChartOption([], "dark");
    expect(light.backgroundColor).toBe(chartThemeTokens("light").background);
    expect(dark.backgroundColor).toBe(chartThemeTokens("dark").background);
  });

  it("keeps the top 8 expense categories and folds the rest into Other", () => {
    const items = Array.from({ length: 11 }, (_, i) => ({
      label: `Expenses:Cat ${i}`,
      total_cents: (i + 1) * 100,
    }));
    const bars = topExpenseBars(items, 8);
    expect(bars).toHaveLength(9);
    expect(bars.slice(0, 8).map((b) => b.total_cents)).toEqual([
      1100, 1000, 900, 800, 700, 600, 500, 400,
    ]);
    expect(bars[8]).toEqual({ label: "Other", total_cents: 300 + 200 + 100 });
  });

  it("does not add Other for 8 or fewer categories and sorts largest first", () => {
    const bars = topExpenseBars(
      [
        { label: "B", total_cents: 5 },
        { label: "A", total_cents: 9 },
      ],
      8,
    );
    expect(bars.map((b) => b.label)).toEqual(["A", "B"]);
  });

  it("builds the expense chart with the largest bar on top and the full path in the tooltip data", () => {
    const option = buildExpenseChartOption(
      [
        { label: "Expenses:Office:Paper", total_cents: 900 },
        { label: "Other", total_cents: 100 },
      ],
      "light",
    );
    const y = option.yAxis as { inverse: boolean; data: string[] };
    expect(y.inverse).toBe(true);
    expect(y.data).toEqual(["Paper", "Other"]);
    const series = option.series as Array<{ data: Array<{ name: string; value: number }> }>;
    expect(series[0].data[0]).toEqual({ name: "Expenses:Office:Paper", value: 900 });
  });
});
