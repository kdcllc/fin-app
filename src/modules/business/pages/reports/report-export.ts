/**
 * Shared export plumbing for the Business Reports tabs: save-path picking, CSV, Excel and PDF
 * export, the chart snapshot for the PDF, and error text. Money stays integer cents; the only
 * text formatting goes through `formatReportDollars`.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import type * as echarts from "echarts";
import {
  profitLossTable,
  reportTableToCsv,
  type BusinessReportTable,
  type ProfitLossReport,
} from "../../../../core";
import { exportReportCsv } from "../../../../report-csv";
import {
  exportReportPdf,
  type ReportPdfSpec,
  type ReportPdfTableRow,
} from "../../../../report-pdf";
import { exportReportXlsx, type ReportXlsxSpec } from "../../../../report-xlsx";
import { PDF_EXPORT_BACKGROUND, formatReportDollars } from "../../../../pages/report-charts";

export type ExportFormat = "csv" | "xlsx" | "pdf";

/** The export functions a report tab uses; every one is injectable for tests. */
export interface ReportExportDeps {
  pickSavePath?: (defaultPath: string) => Promise<string | null>;
  exportReportCsvFn?: (path: string, content: string) => Promise<void>;
  exportReportXlsxFn?: (path: string, spec: ReportXlsxSpec) => Promise<void>;
  exportReportPdfFn?: (path: string, spec: ReportPdfSpec) => Promise<void>;
}

export function reportExportErrorMessage(e: unknown): string {
  if (typeof e === "object" && e !== null && "kind" in e && "message" in e) {
    const typed = e as { kind: string; message: string; path?: string };
    return typed.path !== undefined
      ? `Could not write file to ${typed.path}: ${typed.message}`
      : typed.message;
  }
  return e instanceof Error ? e.message : String(e);
}

export async function pickReportPath(
  pick: ReportExportDeps["pickSavePath"],
  defaultPath: string,
  extension: string,
): Promise<string | null> {
  if (pick !== undefined) return pick(defaultPath);
  return (await save({
    title: `Export report as ${extension.toUpperCase()}`,
    defaultPath,
    filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
  })) as string | null;
}

function decodeDataUrl(dataUrl: string): number[] | null {
  const comma = dataUrl.indexOf(",");
  if (!dataUrl.startsWith("data:image/png;base64,") || comma < 0) return null;
  try {
    const binary = atob(dataUrl.slice(comma + 1));
    const bytes: number[] = [];
    for (let i = 0; i < binary.length; i += 1) bytes.push(binary.charCodeAt(i));
    return bytes;
  } catch {
    return null;
  }
}

/**
 * PNG bytes of a chart on a white page background. Callers pass a chart drawn in the light theme
 * (see `BusinessChart`), because the chart's own background wins over this one.
 */
export function captureChartPngBytes(chart: echarts.ECharts | null): number[] | null {
  if (chart === null) return null;
  try {
    return decodeDataUrl(
      chart.getDataURL({ type: "png", pixelRatio: 1, backgroundColor: PDF_EXPORT_BACKGROUND }),
    );
  } catch {
    return null;
  }
}

/** One block of the PDF: a heading row, optional note rows, then amount rows. */
export interface PdfSection {
  heading: string;
  notes?: string[];
  rows: Array<{ label: string; cents: number; count?: number | null }>;
}

/** Builds the PDF spec: heading and note rows are label-only, amount rows keep the amount column. */
export function buildReportPdfSpec(args: {
  title: string;
  periodLabel: string;
  columnHeaders: string[];
  sections: PdfSection[];
  chartPngBytes?: number[] | null;
}): ReportPdfSpec {
  const tableRows: ReportPdfTableRow[] = [];
  for (const section of args.sections) {
    tableRows.push({ label: section.heading, totalCents: 0, count: null, kind: "section" });
    for (const note of section.notes ?? []) {
      tableRows.push({ label: note, totalCents: 0, count: null, kind: "note" });
    }
    if (section.rows.length === 0 && (section.notes ?? []).length === 0) {
      tableRows.push({ label: "None", totalCents: 0, count: null, kind: "note" });
    }
    for (const row of section.rows) {
      tableRows.push({
        label: row.label,
        totalCents: row.cents,
        count: row.count ?? null,
        kind: "data",
      });
    }
  }
  return {
    title: args.title,
    periodLabel: args.periodLabel,
    columnHeaders: args.columnHeaders,
    tableRows,
    ...(args.chartPngBytes ? { chartPngBytes: args.chartPngBytes } : {}),
  };
}

/** Text for amounts inside PDF labels (months table). */
export const pdfDollars = formatReportDollars;

export interface RunExportArgs {
  format: ExportFormat;
  /** File name without extension. */
  baseName: string;
  table: BusinessReportTable;
  /** Called only for PDF, after the path is chosen, so the chart is captured at export time. */
  buildPdf?: () => ReportPdfSpec;
}

/**
 * Picks a path and writes the file. Returns the path, or null when the user cancelled. Throws on
 * failure; callers show `reportExportErrorMessage`.
 */
export async function runReportExport(
  deps: ReportExportDeps,
  args: RunExportArgs,
): Promise<string | null> {
  const path = await pickReportPath(
    deps.pickSavePath,
    `${args.baseName}.${args.format}`,
    args.format,
  );
  if (path === null) return null;
  if (args.format === "csv") {
    await (deps.exportReportCsvFn ?? exportReportCsv)(path, reportTableToCsv(args.table));
  } else if (args.format === "xlsx") {
    await (deps.exportReportXlsxFn ?? exportReportXlsx)(path, args.table);
  } else {
    if (args.buildPdf === undefined) throw new Error("PDF export is not available here");
    await (deps.exportReportPdfFn ?? exportReportPdf)(path, args.buildPdf());
  }
  return path;
}

export function reportBaseName(sheetName: string): string {
  return sheetName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Loads data for a report tab. A response is used only if it belongs to the newest request, so a
 * slow answer for an earlier business, year or basis never replaces a newer one. `load` must be
 * memoized on exactly the inputs it reads; a new `load` starts a fresh request and hides older data.
 *
 * A change of `refreshKey` (the page was shown again) reads the book again but keeps the data
 * already shown for the same `load`; `refreshing` is true until the fresh data has arrived, so
 * callers can hold exports back. `hold()` does the same from the moment a save starts until the
 * next load has answered; `release()` ends it when the save failed.
 */
export function useGuardedLoad<T>(
  load: () => Promise<T>,
  refreshKey = 0,
): {
  data: T | null;
  error: string | null;
  loading: boolean;
  refreshing: boolean;
  reload: () => void;
  hold: () => void;
  release: () => void;
} {
  const [state, setState] = useState<{
    forLoad: (() => Promise<T>) | null;
    forKey: number;
    forReload: number;
    data: T | null;
    error: string | null;
  }>({ forLoad: null, forKey: refreshKey, forReload: 0, data: null, error: null });
  const [reloadKey, setReloadKey] = useState(0);
  const [saves, setSaves] = useState(0);
  const latest = useRef(0);
  useEffect(() => {
    const id = ++latest.current;
    load().then(
      (data) => {
        if (id === latest.current) {
          setState({ forLoad: load, forKey: refreshKey, forReload: reloadKey, data, error: null });
        }
      },
      (e: unknown) => {
        if (id === latest.current) {
          setState({
            forLoad: load,
            forKey: refreshKey,
            forReload: reloadKey,
            data: null,
            error: reportExportErrorMessage(e),
          });
        }
      },
    );
    return () => {
      latest.current += 1;
    };
  }, [load, reloadKey, refreshKey]);
  const current = state.forLoad === load;
  const hold = useCallback(() => setSaves((n) => n + 1), []);
  const release = useCallback(() => setSaves((n) => Math.max(0, n - 1)), []);
  const reload = useCallback(() => {
    release();
    setReloadKey((k) => k + 1);
  }, [release]);
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    loading: !current,
    refreshing:
      current && (saves > 0 || state.forReload !== reloadKey || state.forKey !== refreshKey),
    reload,
    hold,
    release,
  };
}

/** Notices for a report; exported so the Tax tab can show the same caveats. */
export function profitLossNotices(report: ProfitLossReport): string[] {
  const notices: string[] = [];
  const uncatExpense = report.expenses
    .filter((e) => e.is_uncategorized)
    .reduce((sum, e) => sum + e.total_cents, 0);
  const uncatIncome = report.income
    .filter((l) => l.key === "uncategorized_income")
    .reduce((sum, l) => sum + l.total_cents, 0);
  if (uncatExpense !== 0 || uncatIncome !== 0) {
    notices.push(
      `Uncategorized amounts are included: ${formatReportDollars(uncatExpense)} of expenses and ${formatReportDollars(uncatIncome)} of income. Categorize them for a precise report.`,
    );
  }
  if (report.sales_tax_cents !== 0) {
    notices.push(
      `Income includes ${formatReportDollars(report.sales_tax_cents)} of sales tax collected on invoices.`,
    );
  }
  if (report.unlinked_payments.count > 0) {
    notices.push(
      `${report.unlinked_payments.count} invoice ${report.unlinked_payments.count === 1 ? "payment" : "payments"} totaling ${formatReportDollars(report.unlinked_payments.total_cents)} ${report.unlinked_payments.count === 1 ? "is" : "are"} not linked to a deposit. If the deposit is also in your accounts, it may be counted twice.`,
    );
  }
  return notices;
}

export function profitLossHasData(report: ProfitLossReport): boolean {
  return (
    report.income_cents !== 0 ||
    report.expense_cents !== 0 ||
    report.income.length > 0 ||
    report.expenses.length > 0
  );
}

/**
 * The Profit & loss file contents: the core table, led by a row that states the year and basis,
 * followed by the monthly income, expenses and profit. Money stays integer cents cells.
 */
export function profitLossExportTable(report: ProfitLossReport): BusinessReportTable {
  const base = profitLossTable(report);
  const basisLabel = report.basis === "cash" ? "Cash" : "Accrual";
  const text = (value: string) => ({ kind: "text", value }) as const;
  const cents = (amountCents: number) => ({ kind: "cents", amountCents }) as const;
  const rows: BusinessReportTable["rows"] = [
    { cells: [text("Report"), text(`Year ${report.year}, ${basisLabel} basis`), text("")] },
    ...base.rows,
  ];
  const kinds = [
    ["Month income", "income_cents"],
    ["Month expenses", "expense_cents"],
    ["Month profit", "profit_cents"],
  ] as const;
  for (const [section, field] of kinds) {
    for (const m of report.months) {
      rows.push({ cells: [text(section), text(m.month), cents(m[field])] });
    }
  }
  return {
    sheetName: `Profit and loss ${report.year} ${basisLabel}`,
    headers: base.headers,
    rows,
  };
}
