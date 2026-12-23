import type { EChartsOption } from "echarts";
import { formatCentsDecimal, type ReportGrain, type ReportRow } from "../core";
import { formatCents } from "../ui-format";

export type ChartTheme = "light" | "dark";

/*
 * Canvas colours. ECharts and the PDF export draw to a canvas, so they cannot read CSS variables;
 * this is the documented carve-out from SC1 (no colour literals outside tokens.css). Every
 * constant below mirrors a token from src/styles/tokens.css; CHART_TOKEN_SOURCES names the token
 * and tests/report-charts.test.ts asserts the values stay equal to it.
 */
export interface ChartThemeTokens {
  background: string;
  text: string;
  muted: string;
  axis: string;
  splitLine: string;
  /** Categorical series colours, in order. */
  series: string[];
}

/** The token each colour constant mirrors (same names in both themes). */
export const CHART_TOKEN_SOURCES = {
  background: "--color-surface-raised",
  text: "--color-text",
  muted: "--color-text-muted",
  axis: "--color-border-strong",
  splitLine: "--color-border",
  series: [
    "--color-accent",
    "--color-positive",
    "--color-warning",
    "--color-info",
    "--color-negative",
  ],
} as const;

const THEME_TOKENS: Record<ChartTheme, ChartThemeTokens> = {
  light: {
    background: "#ffffff", // --color-surface-raised
    text: "#111827", // --color-text
    muted: "#4b5563", // --color-text-muted
    axis: "#767f8f", // --color-border-strong
    splitLine: "#d5d9e0", // --color-border
    // --color-accent, --color-positive, --color-warning, --color-info, --color-negative
    series: ["#2456c7", "#166534", "#8a5a00", "#1d4f91", "#b3261e"],
  },
  dark: {
    background: "#232831", // --color-surface-raised
    text: "#f1f3f6", // --color-text
    muted: "#a6aebb", // --color-text-muted
    axis: "#7a8696", // --color-border-strong
    splitLine: "#4a5362", // --color-border
    // --color-accent, --color-positive, --color-warning, --color-info, --color-negative
    series: ["#7aa2f0", "#5ddf8a", "#f5c451", "#8db5f5", "#ff9a92"],
  },
};

/**
 * PDF export background. Deliberately light in every theme: the PDF is a printable document, so
 * the chart image is composited on white even when the app shows the dark theme. Mirrors the
 * light-theme --color-surface token (checked in tests/report-charts.test.ts).
 */
export const PDF_EXPORT_BACKGROUND = "#ffffff";

export function formatReportDollars(amountCents: number): string {
  const formatted = formatCentsDecimal(amountCents);
  if (formatted.startsWith("-")) {
    return `-$${formatted.slice(1)}`;
  }
  return `$${formatted}`;
}

export interface ChartSpec {
  dimension: "category" | "payee" | "account" | "total";
  grain: ReportGrain;
}

function baseOption(theme: ChartTheme): EChartsOption {
  const tokens = THEME_TOKENS[theme];
  return {
    backgroundColor: tokens.background,
    color: tokens.series,
    textStyle: { color: tokens.text },
    tooltip: {
      trigger: "item",
      valueFormatter: (value) => formatReportDollars(Number(value)),
    },
  };
}

function axisStyle(theme: ChartTheme) {
  const tokens = THEME_TOKENS[theme];
  return {
    axisLine: { lineStyle: { color: tokens.axis } },
    axisLabel: { color: tokens.muted },
    splitLine: { lineStyle: { color: tokens.splitLine } },
  };
}

export function buildChartOption(
  rows: ReportRow[],
  spec: ChartSpec,
  theme: ChartTheme,
): EChartsOption {
  const tokens = THEME_TOKENS[theme];
  const option = baseOption(theme);

  if (spec.dimension === "category" && spec.grain === "all") {
    return {
      ...option,
      tooltip: { ...option.tooltip, trigger: "item" },
      series: [
        {
          type: "pie",
          radius: "65%",
          data: rows.map((row) => ({
            name: row.groupLabel,
            value: row.total_cents,
          })),
          label: { color: tokens.text },
        },
      ],
    };
  }

  if (spec.dimension === "payee" && spec.grain === "all") {
    return {
      ...option,
      tooltip: { ...option.tooltip, trigger: "axis" },
      grid: { left: "3%", right: "4%", bottom: "3%", containLabel: true },
      xAxis: {
        type: "category",
        data: rows.map((row) => row.groupLabel),
        ...axisStyle(theme),
      },
      yAxis: {
        type: "value",
        ...axisStyle(theme),
        axisLabel: {
          color: tokens.muted,
          formatter: (value: number) => formatReportDollars(value),
        },
      },
      series: [
        {
          type: "bar",
          data: rows.map((row) => row.total_cents),
        },
      ],
    };
  }

  if (spec.dimension === "account" && spec.grain === "all") {
    return {
      ...option,
      tooltip: { ...option.tooltip, trigger: "item" },
      series: [
        {
          type: "pie",
          radius: "65%",
          data: rows.map((row) => ({
            name: row.groupLabel,
            value: row.total_cents,
          })),
          label: { color: tokens.text },
        },
      ],
    };
  }

  if (spec.dimension === "total" && spec.grain === "month") {
    return {
      ...option,
      tooltip: { ...option.tooltip, trigger: "axis" },
      grid: { left: "3%", right: "4%", bottom: "3%", containLabel: true },
      xAxis: {
        type: "category",
        data: rows.map((row) => row.periodKey),
        ...axisStyle(theme),
      },
      yAxis: {
        type: "value",
        ...axisStyle(theme),
        axisLabel: {
          color: tokens.muted,
          formatter: (value: number) => formatReportDollars(value),
        },
      },
      series: [
        {
          type: "line",
          areaStyle: {},
          data: rows.map((row) => row.total_cents),
        },
      ],
    };
  }

  if (spec.dimension === "total" && spec.grain === "year") {
    return {
      ...option,
      tooltip: { ...option.tooltip, trigger: "axis" },
      grid: { left: "3%", right: "4%", bottom: "3%", containLabel: true },
      xAxis: {
        type: "category",
        data: rows.map((row) => row.periodKey),
        ...axisStyle(theme),
      },
      yAxis: {
        type: "value",
        ...axisStyle(theme),
        axisLabel: {
          color: tokens.muted,
          formatter: (value: number) => formatReportDollars(value),
        },
      },
      series: [
        {
          type: "bar",
          data: rows.map((row) => row.total_cents),
        },
      ],
    };
  }

  return option;
}

export function chartThemeTokens(theme: ChartTheme): ChartThemeTokens {
  return THEME_TOKENS[theme];
}

/* ---------------------------------------------------------------- business charts */

/** One bar of the expense chart. */
export interface ExpenseBar {
  label: string;
  total_cents: number;
}

/** Shows the largest `limit` categories and folds the rest into a final "Other" bar. */
export function topExpenseBars(items: ExpenseBar[], limit = 8): ExpenseBar[] {
  const sorted = [...items].sort(
    (a, b) => b.total_cents - a.total_cents || a.label.localeCompare(b.label),
  );
  if (sorted.length <= limit) return sorted;
  const rest = sorted.slice(limit);
  const other = rest.reduce((sum, item) => sum + item.total_cents, 0);
  return [...sorted.slice(0, limit), { label: "Other", total_cents: other }];
}

/** Last path segment of an account label, so a bar axis stays readable; the tooltip keeps the path. */
function shortLabel(label: string): string {
  const parts = label.split(/:(?!\s)/);
  return (parts[parts.length - 1] ?? label).trim();
}

export interface MonthPoint {
  month: string;
  income_cents: number;
  expense_cents: number;
  profit_cents: number;
}

/** Amounts beside bars and in tooltips of the business charts: "$5,400.00", "-$1,250.00". */
export function formatChartDollars(amountCents: number): string {
  return formatCents(amountCents);
}

/** Axis tick text: "$1,000" for a whole-dollar tick, "$1,000.50" when the ticks carry cents. */
export function formatAxisDollars(amountCents: number, wholeDollars: boolean): string {
  const text = formatCents(amountCents);
  return wholeDollars ? text.replace(/\.\d{2}$/, "") : text;
}

/**
 * A tick step in whole cents (1, 2 or 5 times a power of ten) for about five ticks over the data
 * and zero. The axis uses it as its `interval`, so every tick is a multiple of it and the labels
 * can be written without cents exactly when the step is a whole number of dollars.
 */
export function niceTickStep(values: number[]): number {
  const lo = Math.min(0, ...values);
  const hi = Math.max(0, ...values);
  const raw = (hi - lo) / 5;
  if (raw <= 0) return 100;
  const power = 10 ** Math.floor(Math.log10(raw));
  const unit = raw / power;
  const mult = unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10;
  return Math.max(1, Math.round(mult * power));
}

/**
 * Every how-manyth tick label to show so the shown ones never overlap: 1 when all fit, else the
 * smallest whole step. Hiding by a fixed step keeps the spacing even, unlike overlap hiding.
 */
export function axisLabelSkip(tickCount: number, labelChars: number, axisPx: number): number {
  if (tickCount <= 1 || axisPx <= 0) return 1;
  const labelPx = labelChars * 8 + 16;
  return Math.max(1, Math.ceil(labelPx / (axisPx / tickCount)));
}

function dollarAxis(theme: ChartTheme, values: number[], axisPx?: number) {
  const tokens = THEME_TOKENS[theme];
  const step = niceTickStep(values);
  const whole = step % 100 === 0;
  const min = Math.floor(Math.min(0, ...values) / step) * step;
  const max = Math.max(1, Math.ceil(Math.max(0, ...values) / step)) * step;
  const ticks = Math.round((max - min) / step) + 1;
  const chars = Math.max(
    formatAxisDollars(min, whole).length,
    formatAxisDollars(max, whole).length,
  );
  const skip = axisPx === undefined ? 1 : axisLabelSkip(ticks, chars, axisPx);
  return {
    type: "value" as const,
    minInterval: 1,
    interval: step,
    min,
    max,
    ...axisStyle(theme),
    axisLabel: {
      color: tokens.muted,
      hideOverlap: true,
      formatter: (value: number) =>
        Math.abs(Math.round(value / step)) % skip === 0 ? formatAxisDollars(value, whole) : "",
    },
  };
}

/** The shared option with the business tooltip amounts (thousands separators and cents). */
function businessBase(theme: ChartTheme): EChartsOption {
  const base = baseOption(theme);
  return {
    ...base,
    tooltip: { ...base.tooltip, valueFormatter: (value) => formatChartDollars(Number(value)) },
  };
}

/**
 * Monthly income and expenses as bars (the expense bars carry a pattern, so they differ from the
 * income bars by more than colour) with profit as a line with diamond markers. The category axis
 * sits at the bottom of the plot, not on zero, so month labels never overlap negative values,
 * and a zero line marks the break-even level.
 */
export function buildProfitLossChartOption(months: MonthPoint[], theme: ChartTheme): EChartsOption {
  const tokens = THEME_TOKENS[theme];
  const base = businessBase(theme);
  return {
    ...base,
    aria: { enabled: true, decal: { show: true } },
    tooltip: { ...base.tooltip, trigger: "axis" },
    legend: { top: 0, textStyle: { color: tokens.text } },
    grid: { left: "3%", right: "4%", top: 36, bottom: "3%", containLabel: true },
    xAxis: {
      type: "category",
      data: months.map((m) => m.month),
      ...axisStyle(theme),
      axisLine: { onZero: false, lineStyle: { color: tokens.axis } },
    },
    yAxis: dollarAxis(
      theme,
      months.flatMap((m) => [m.income_cents, m.expense_cents, m.profit_cents]),
    ),
    series: [
      {
        name: "Income",
        type: "bar",
        data: months.map((m) => m.income_cents),
        itemStyle: { color: tokens.series[1], decal: { symbol: "none" } },
      },
      {
        name: "Expenses",
        type: "bar",
        data: months.map((m) => m.expense_cents),
        itemStyle: {
          color: tokens.series[2],
          decal: { symbol: "rect", dashArrayX: [1, 0], dashArrayY: [2, 3], rotation: Math.PI / 4 },
        },
      },
      {
        name: "Profit",
        type: "line",
        symbol: "diamond",
        symbolSize: 9,
        lineStyle: { width: 3, type: "dashed", color: tokens.series[0] },
        itemStyle: { color: tokens.series[0] },
        data: months.map((m) => m.profit_cents),
        markLine: {
          silent: true,
          symbol: "none",
          label: { show: false },
          lineStyle: { color: tokens.text, type: "solid", width: 1 },
          data: [{ yAxis: 0 }],
        },
      },
    ],
  };
}

/** Horizontal bars, largest first and at the top, with the full account path in the tooltip. */
export function buildExpenseChartOption(
  bars: ExpenseBar[],
  theme: ChartTheme,
  chartWidth = 900,
): EChartsOption {
  const tokens = THEME_TOKENS[theme];
  // Category labels may use about a third of the chart before they are cut (never under 150 px).
  const labelWidth = Math.max(150, Math.round(chartWidth / 3));
  const grid = { left: "3%", right: 80, top: 8, bottom: "3%", containLabel: true };
  const base = businessBase(theme);
  return {
    ...base,
    aria: { enabled: true, decal: { show: true } },
    tooltip: { ...base.tooltip, trigger: "item" },
    grid,
    xAxis: dollarAxis(
      theme,
      bars.map((b) => b.total_cents),
      chartWidth - labelWidth - 80,
    ),
    yAxis: {
      type: "category",
      inverse: true,
      data: bars.map((b) => shortLabel(b.label)),
      ...axisStyle(theme),
      axisLabel: { color: tokens.muted, width: labelWidth, overflow: "truncate" },
    },
    series: [
      {
        name: "Expenses",
        type: "bar",
        data: bars.map((b) => ({ name: b.label, value: b.total_cents })),
        itemStyle: { color: tokens.series[2] },
        label: {
          show: true,
          position: "right",
          color: tokens.text,
          formatter: (p: { value?: unknown }) => formatChartDollars(Number(p.value)),
        },
      },
    ],
  };
}
