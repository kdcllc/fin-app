import type { EChartsOption } from "echarts";
import { formatCentsDecimal, type ReportGrain, type ReportRow } from "../core";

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
    splitLine: "#2f353f", // --color-border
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
