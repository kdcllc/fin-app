import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CHART_TOKEN_SOURCES,
  PDF_EXPORT_BACKGROUND,
  buildChartOption,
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
    const formatter = option.tooltip?.valueFormatter as (value: number) => string;
    expect(formatter(12_345)).toBe("$123.45");
  });

  it.each([
    { dimension: "payee", grain: "all" as const },
    { dimension: "total", grain: "month" as const },
    { dimension: "total", grain: "year" as const },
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
