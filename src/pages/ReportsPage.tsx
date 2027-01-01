import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as echarts from "echarts";
import { FileDown, FileSpreadsheet, FileText } from "lucide-react";
import { save } from "@tauri-apps/plugin-dialog";
import {
  ACCOUNT_VIEW_PRESETS,
  ValidationError,
  allTimeWindow,
  calendarYearWindow,
  formatPaymentsCsv,
  formatReportCsv,
  formatYearSheetCsv,
  getBillPayGridForYear,
  listPaymentsForReport,
  reportScopeForView,
  runReportQuery,
  trailing12Window,
  type ReportAccountScope,
  type ReportRow,
  type SavedAccountView,
  type Repositories,
} from "../core";
import { exportReportCsv, type ExportReportCsvError } from "../report-csv";
import { exportReportPdf, type ExportReportPdfError, type ReportPdfSpec } from "../report-pdf";
import {
  buildPaymentsXlsxSpec,
  buildReportTableXlsxSpec,
  buildYearSheetXlsxSpec,
  exportReportXlsx,
  type ExportReportXlsxError,
  type ReportXlsxSpec,
} from "../report-xlsx";
import {
  Button,
  Card,
  Checkbox,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  PageHeader,
  Select,
  Spinner,
  StatCard,
  TextInput,
  Toolbar,
  ToolbarButton,
  DataTable,
  DateInput,
  type DataTableColumn,
} from "../components";
import { useAccountChanges } from "../account-changes";
import { useResolvedTheme } from "../ui-preferences";
import { PDF_EXPORT_BACKGROUND, buildChartOption, formatReportDollars } from "./report-charts";
import {
  buildReportFilter,
  buildReportPeriodLabel,
  isEmptyViewCriteria,
  paymentsDefaultFileName,
  reportPdfDefaultFileName,
  reportTableDefaultFileName,
  REPORT_TYPES,
  resolveQueryWindow,
  yearFromFilterTo,
  yearSheetDefaultFileName,
  type CategoryFilterSelection,
  type ReportTypeId,
  type WindowPreset,
} from "./reports-page-utils";

export type { ReportTypeId, WindowPreset } from "./reports-page-utils";

export interface ReportsPageProps {
  repos: Repositories;
  /** Injectable clock for tests — defaults to `new Date()`. */
  asOfDate?: Date;
  /** First-paint calendar year — defaults to the year of `asOfDate`. */
  initialYear?: number;
  pickSavePath?: (defaultPath: string) => Promise<string | null>;
  exportReportPdfFn?: (path: string, spec: ReportPdfSpec) => Promise<void>;
  exportReportCsvFn?: (path: string, content: string) => Promise<void>;
  exportReportXlsxFn?: (path: string, spec: ReportXlsxSpec) => Promise<void>;
}

function toUiErrorMessage(error: unknown): string {
  if (error instanceof ValidationError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

function decodeDataUrlToBytes(dataUrl: string): Uint8Array | null {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return null;
  const base64 = dataUrl.slice(comma + 1);
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

function captureChartPngBytes(chart: echarts.ECharts | null): number[] | null {
  if (!chart) return null;
  try {
    const dataUrl = chart.getDataURL({
      type: "png",
      pixelRatio: 1,
      // Light on purpose in every theme: the PDF is a printable document.
      backgroundColor: PDF_EXPORT_BACKGROUND,
    });
    const bytes = decodeDataUrlToBytes(dataUrl);
    return bytes ? Array.from(bytes) : null;
  } catch {
    return null;
  }
}

function exportErrorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "kind" in error) {
    const typed = error as ExportReportPdfError | ExportReportCsvError | ExportReportXlsxError;
    if (typed.kind === "write_failed") {
      return `Could not write file to ${typed.path}: ${typed.message}`;
    }
    if (typed.kind === "invalid_chart_image") {
      return `Could not embed chart image: ${typed.message}`;
    }
    if (typed.kind === "build_failed") {
      return `Could not build export file: ${typed.message}`;
    }
  }
  return toUiErrorMessage(error);
}

async function pickExportPath(
  pickSavePath: ReportsPageProps["pickSavePath"],
  title: string,
  defaultPath: string,
  extensions: string[],
): Promise<string | null> {
  if (pickSavePath !== undefined) {
    return pickSavePath(defaultPath);
  }
  return (await save({
    title,
    defaultPath,
    filters: [{ name: extensions[0]?.toUpperCase() ?? "File", extensions }],
  })) as string | null;
}

interface ReportTableRow {
  id: string;
  label: string;
  totalCents: number;
  count: number;
}

export function ReportsPage({
  repos,
  asOfDate,
  initialYear,
  pickSavePath,
  exportReportPdfFn = exportReportPdf,
  exportReportCsvFn = exportReportCsv,
  exportReportXlsxFn = exportReportXlsx,
}: ReportsPageProps) {
  const asOf = useMemo(() => asOfDate ?? new Date(), [asOfDate]);
  const defaultYear = initialYear ?? asOf.getFullYear();

  const [windowPreset, setWindowPreset] = useState<WindowPreset>("calendar-year");
  const [calendarYear, setCalendarYear] = useState(defaultYear);
  const [customFrom, setCustomFrom] = useState(`${defaultYear}-01-01`);
  const [customTo, setCustomTo] = useState(`${defaultYear}-12-31`);
  const [accountIdText, setAccountIdText] = useState("");
  const [categorySelection, setCategorySelection] = useState<CategoryFilterSelection>("all");
  const [reportTypeId, setReportTypeId] = useState<ReportTypeId>("category-breakdown");
  const [viewValue, setViewValue] = useState("preset:all");
  const [savedViews, setSavedViews] = useState<SavedAccountView[]>([]);
  const [viewScope, setViewScope] = useState<ReportAccountScope | undefined>(undefined);
  const [viewNotice, setViewNotice] = useState(false);
  const [viewError, setViewError] = useState<string | null>(null);
  const viewRequestRef = useRef(0);

  const [accounts, setAccounts] = useState<Array<{ id: number; name: string; archived: boolean }>>(
    [],
  );
  const [categories, setCategories] = useState<
    Array<{ id: number; name: string; archived: boolean }>
  >([]);
  const [entityListsReady, setEntityListsReady] = useState(false);
  const [showClosed, setShowClosed] = useState(false);
  const { version: accountVersion } = useAccountChanges();

  const [loadState, setLoadState] = useState<"loading" | "idle">("loading");
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<ReportRow[]>([]);
  const [emptyBook, setEmptyBook] = useState(false);
  const theme = useResolvedTheme();
  const [exportState, setExportState] = useState<"idle" | "exporting">("idle");
  const [exportError, setExportError] = useState<string | null>(null);

  const chartContainerRef = useRef<HTMLDivElement | null>(null);
  const chartInstanceRef = useRef<echarts.ECharts | null>(null);

  const activeReport = useMemo(
    () => REPORT_TYPES.find((report) => report.id === reportTypeId) ?? REPORT_TYPES[0],
    [reportTypeId],
  );

  const fromError =
    windowPreset === "custom" && customFrom === "" ? "Enter a start date." : undefined;
  const toError = windowPreset === "custom" && customTo === "" ? "Enter an end date." : undefined;
  const orderError =
    windowPreset === "custom" && customFrom !== "" && customTo !== "" && customFrom > customTo
      ? "Start date must be on or before end date."
      : undefined;
  const rangeInvalid = !!(fromError || toError || orderError);

  const resolveBaseWindow = useCallback(async (): Promise<{ from: string; to: string } | null> => {
    switch (windowPreset) {
      case "calendar-year":
        return calendarYearWindow(calendarYear);
      case "trailing-12":
        return trailing12Window(asOf);
      case "all-time":
        return allTimeWindow(repos);
      case "custom":
        return { from: customFrom, to: customTo };
    }
  }, [windowPreset, calendarYear, asOf, repos, customFrom, customTo]);

  const reportRequestRef = useRef(0);
  useEffect(
    () => () => {
      reportRequestRef.current += 1;
    },
    [],
  );

  const refreshReport = useCallback(async () => {
    const request = ++reportRequestRef.current;
    const isStale = () => request !== reportRequestRef.current;
    if (rangeInvalid) {
      setRows([]);
      setEmptyBook(false);
      setError(null);
      setLoadState("idle");
      return;
    }
    setLoadState("loading");
    try {
      const baseWindow = await resolveBaseWindow();
      if (isStale()) return;
      if (!baseWindow) {
        setRows([]);
        setEmptyBook(true);
        setError(null);
        return;
      }

      if (windowPreset === "custom" && baseWindow.from > baseWindow.to) {
        // Never query an inverted range, whatever state the closure that started this run saw.
        setRows([]);
        setEmptyBook(false);
        setError(null);
        return;
      }

      setEmptyBook(false);
      const queryWindow = resolveQueryWindow(reportTypeId, windowPreset, calendarYear, baseWindow);
      const filter = buildReportFilter(queryWindow, accountIdText, categorySelection, viewScope);
      const result = await runReportQuery(repos, {
        dimension: activeReport.dimension,
        grain: activeReport.grain,
        filter,
      });
      if (isStale()) return;
      setRows(result);
      setError(null);
    } catch (e) {
      if (isStale()) return;
      setRows([]);
      setError(toUiErrorMessage(e));
    } finally {
      if (!isStale()) setLoadState("idle");
    }
  }, [
    rangeInvalid,
    resolveBaseWindow,
    reportTypeId,
    windowPreset,
    calendarYear,
    accountIdText,
    categorySelection,
    viewScope,
    repos,
    activeReport.dimension,
    activeReport.grain,
  ]);

  useEffect(() => {
    void (async () => {
      try {
        const [nextAccounts, nextCategories] = await Promise.all([
          repos.accounts.list({ includeArchived: true }),
          repos.categories.list({ includeArchived: true }),
        ]);
        setAccounts(nextAccounts);
        setCategories(nextCategories);
        setEntityListsReady(true);
      } catch (e) {
        setError(toUiErrorMessage(e));
        setLoadState("idle");
        setEntityListsReady(true);
      }
    })();
  }, [repos, accountVersion]);

  useEffect(() => {
    void (async () => {
      try {
        setSavedViews(await repos.accountViews.list());
      } catch (e) {
        setViewError(toUiErrorMessage(e));
      }
    })();
  }, [repos]);

  const handleViewChange = useCallback(
    async (value: string) => {
      setViewValue(value);
      const request = ++viewRequestRef.current;
      try {
        const criteria = value.startsWith("saved:")
          ? savedViews.find((view) => `saved:${view.id}` === value)?.criteria
          : ACCOUNT_VIEW_PRESETS.find((preset) => `preset:${preset.id}` === value)?.criteria;
        if (!criteria) throw new Error("Selected account view is no longer available.");
        const ledgerAccounts = await repos.ledger.listAccounts();
        const uncategorized = await repos.ledger.getSystemAccount("uncategorized");
        const scope = reportScopeForView(criteria, ledgerAccounts, uncategorized?.id ?? null);
        if (request !== viewRequestRef.current) return;
        setViewError(null);
        setViewNotice(!scope.scoped && !isEmptyViewCriteria(criteria));
        setViewScope(scope);
      } catch (e) {
        if (request !== viewRequestRef.current) return;
        setViewNotice(false);
        setViewScope(undefined);
        setViewError(toUiErrorMessage(e));
      }
    },
    [repos, savedViews],
  );

  useEffect(() => {
    const timeoutId = setTimeout(() => {
      void refreshReport();
    }, 0);
    return () => clearTimeout(timeoutId);
  }, [refreshReport]);

  useEffect(() => {
    const container = chartContainerRef.current;
    if (!container || loadState !== "idle" || error || emptyBook || rows.length === 0) {
      chartInstanceRef.current?.dispose();
      chartInstanceRef.current = null;
      return;
    }

    try {
      const chart = chartInstanceRef.current ?? echarts.init(container);
      chartInstanceRef.current = chart;
      chart.setOption(
        {
          ...buildChartOption(
            rows,
            { dimension: activeReport.dimension, grain: activeReport.grain },
            theme,
          ),
          animation: !(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false),
        },
        true,
      );
    } catch {
      chartInstanceRef.current?.dispose();
      chartInstanceRef.current = null;
    }

    return () => {
      chartInstanceRef.current?.dispose();
      chartInstanceRef.current = null;
    };
  }, [rows, theme, activeReport.dimension, activeReport.grain, loadState, error, emptyBook]);

  const showPeriodColumn = activeReport.grain === "month" || activeReport.grain === "year";

  const resolveExportContext = useCallback(async () => {
    const baseWindow = await resolveBaseWindow();
    if (!baseWindow) return null;

    const queryWindow = resolveQueryWindow(reportTypeId, windowPreset, calendarYear, baseWindow);
    const filter = buildReportFilter(queryWindow, accountIdText, categorySelection, viewScope);
    const exportYear = yearFromFilterTo(queryWindow.to);
    return { queryWindow, filter, exportYear };
  }, [
    resolveBaseWindow,
    reportTypeId,
    windowPreset,
    calendarYear,
    accountIdText,
    categorySelection,
    viewScope,
  ]);

  const runExport = useCallback(async (action: () => Promise<void>) => {
    setExportState("exporting");
    setExportError(null);
    try {
      await action();
    } catch (exportFailure) {
      setExportError(exportErrorMessage(exportFailure));
    } finally {
      setExportState("idle");
    }
  }, []);

  const handleExportPdf = useCallback(async () => {
    if (rows.length === 0 || loadState !== "idle" || error) return;

    const context = await resolveExportContext();
    if (!context) return;

    const { queryWindow } = context;
    const defaultPath = reportPdfDefaultFileName(reportTypeId, context.exportYear);
    const path = await pickExportPath(pickSavePath, "Export report as PDF", defaultPath, ["pdf"]);

    if (!path) return;

    const labelHeader = showPeriodColumn ? "Period" : "Group";
    const chartPngBytes = captureChartPngBytes(chartInstanceRef.current);
    const spec: ReportPdfSpec = {
      title: activeReport.label,
      periodLabel: buildReportPeriodLabel(
        windowPreset,
        calendarYear,
        customFrom,
        customTo,
        queryWindow,
      ),
      columnHeaders: [labelHeader, "Total", "Count"],
      tableRows: rows.map((row) => ({
        label: showPeriodColumn ? row.periodKey : row.groupLabel,
        totalCents: row.total_cents,
        count: row.count,
      })),
      ...(chartPngBytes ? { chartPngBytes } : {}),
    };

    await runExport(() => exportReportPdfFn(path, spec));
  }, [
    rows,
    loadState,
    error,
    resolveExportContext,
    reportTypeId,
    pickSavePath,
    showPeriodColumn,
    activeReport.label,
    windowPreset,
    calendarYear,
    customFrom,
    customTo,
    exportReportPdfFn,
    runExport,
  ]);

  const handleExportReportTableXlsx = useCallback(async () => {
    if (rows.length === 0 || loadState !== "idle" || error) return;

    const context = await resolveExportContext();
    if (!context) return;

    const defaultPath = reportTableDefaultFileName(reportTypeId, context.exportYear, "xlsx");
    const path = await pickExportPath(pickSavePath, "Export report table as Excel", defaultPath, [
      "xlsx",
    ]);
    if (!path) return;

    const spec = buildReportTableXlsxSpec(rows, showPeriodColumn);
    await runExport(() => exportReportXlsxFn(path, spec));
  }, [
    rows,
    loadState,
    error,
    resolveExportContext,
    reportTypeId,
    pickSavePath,
    showPeriodColumn,
    exportReportXlsxFn,
    runExport,
  ]);

  const handleExportReportTableCsv = useCallback(async () => {
    if (rows.length === 0 || loadState !== "idle" || error) return;

    const context = await resolveExportContext();
    if (!context) return;

    const defaultPath = reportTableDefaultFileName(reportTypeId, context.exportYear, "csv");
    const path = await pickExportPath(pickSavePath, "Export report table as CSV", defaultPath, [
      "csv",
    ]);
    if (!path) return;

    await runExport(() => exportReportCsvFn(path, formatReportCsv(rows)));
  }, [
    rows,
    loadState,
    error,
    resolveExportContext,
    reportTypeId,
    pickSavePath,
    exportReportCsvFn,
    runExport,
  ]);

  const handleExportPaymentsXlsx = useCallback(async () => {
    if (loadState !== "idle" || error || emptyBook) return;

    const context = await resolveExportContext();
    if (!context) return;

    const defaultPath = paymentsDefaultFileName(context.exportYear, "xlsx");
    const path = await pickExportPath(pickSavePath, "Export raw payments as Excel", defaultPath, [
      "xlsx",
    ]);
    if (!path) return;

    const payments = await listPaymentsForReport(repos, context.filter);
    const spec = buildPaymentsXlsxSpec(payments);
    await runExport(() => exportReportXlsxFn(path, spec));
  }, [
    loadState,
    error,
    emptyBook,
    resolveExportContext,
    pickSavePath,
    repos,
    exportReportXlsxFn,
    runExport,
  ]);

  const handleExportPaymentsCsv = useCallback(async () => {
    if (loadState !== "idle" || error || emptyBook) return;

    const context = await resolveExportContext();
    if (!context) return;

    const defaultPath = paymentsDefaultFileName(context.exportYear, "csv");
    const path = await pickExportPath(pickSavePath, "Export raw payments as CSV", defaultPath, [
      "csv",
    ]);
    if (!path) return;

    const payments = await listPaymentsForReport(repos, context.filter);
    await runExport(() => exportReportCsvFn(path, formatPaymentsCsv(payments)));
  }, [
    loadState,
    error,
    emptyBook,
    resolveExportContext,
    pickSavePath,
    repos,
    exportReportCsvFn,
    runExport,
  ]);

  const handleExportYearSheetXlsx = useCallback(async () => {
    if (loadState !== "idle" || error || emptyBook) return;

    const context = await resolveExportContext();
    if (!context) return;

    const defaultPath = yearSheetDefaultFileName(context.exportYear, "xlsx");
    const path = await pickExportPath(pickSavePath, "Export year sheet as Excel", defaultPath, [
      "xlsx",
    ]);
    if (!path) return;

    const grid = await getBillPayGridForYear(repos, context.exportYear);
    const spec = buildYearSheetXlsxSpec(grid);
    await runExport(() => exportReportXlsxFn(path, spec));
  }, [
    loadState,
    error,
    emptyBook,
    resolveExportContext,
    pickSavePath,
    repos,
    exportReportXlsxFn,
    runExport,
  ]);

  const handleExportYearSheetCsv = useCallback(async () => {
    if (loadState !== "idle" || error || emptyBook) return;

    const context = await resolveExportContext();
    if (!context) return;

    const defaultPath = yearSheetDefaultFileName(context.exportYear, "csv");
    const path = await pickExportPath(pickSavePath, "Export year sheet as CSV", defaultPath, [
      "csv",
    ]);
    if (!path) return;

    const grid = await getBillPayGridForYear(repos, context.exportYear);
    await runExport(() => exportReportCsvFn(path, formatYearSheetCsv(grid)));
  }, [
    loadState,
    error,
    emptyBook,
    resolveExportContext,
    pickSavePath,
    repos,
    exportReportCsvFn,
    runExport,
  ]);

  const exportBusy = exportState === "exporting";
  const reportTableExportDisabled =
    loadState !== "idle" || !!error || emptyBook || rows.length === 0 || exportBusy || rangeInvalid;
  const tabularExportDisabled =
    loadState !== "idle" || !!error || emptyBook || exportBusy || rangeInvalid;

  const tableRows = useMemo<ReportTableRow[]>(
    () =>
      rows.map((row, index) => ({
        id: showPeriodColumn
          ? `${row.periodKey ?? "period"}-${index}`
          : `${row.groupKey ?? "null"}|${row.groupLabel}|${index}`,
        label: (showPeriodColumn ? row.periodKey : row.groupLabel) ?? "",
        totalCents: row.total_cents,
        count: row.count,
      })),
    [rows, showPeriodColumn],
  );

  const columns = useMemo<Array<DataTableColumn<ReportTableRow>>>(
    () => [
      { id: "label", header: showPeriodColumn ? "Period" : "Group", cell: (row) => row.label },
      {
        id: "total",
        header: "Total",
        align: "end",
        width: "md",
        cell: (row) => <Money cents={row.totalCents} />,
      },
      { id: "count", header: "Count", align: "end", width: "sm", cell: (row) => row.count },
    ],
    [showPeriodColumn],
  );

  const totals = useMemo(
    () => ({
      cents: rows.reduce((sum, row) => sum + row.total_cents, 0),
      count: rows.reduce((sum, row) => sum + row.count, 0),
    }),
    [rows],
  );

  const resetFilters = useCallback(() => {
    setWindowPreset("calendar-year");
    setCalendarYear(defaultYear);
    setCustomFrom(`${defaultYear}-01-01`);
    setCustomTo(`${defaultYear}-12-31`);
    setAccountIdText("");
    setCategorySelection("all");
    void handleViewChange("preset:all");
  }, [defaultYear, handleViewChange]);

  // The results DataTable renders its own <table>; tag it so page-level CSS and tests can find it.
  const tagResultsTable = useCallback((wrap: HTMLDivElement | null) => {
    wrap?.querySelector("table")?.classList.add("reports-table");
  }, []);

  const hasRows = loadState === "idle" && !error && !emptyBook && !rangeInvalid && rows.length > 0;
  const showEmpty =
    loadState === "idle" && !error && !rangeInvalid && (emptyBook || rows.length === 0);

  return (
    <section className="page reports-page">
      <PageHeader
        title="Reports"
        subtitle="Spending summaries with charts and data tables."
        actions={
          <Toolbar aria-label="Export" className="reports-export-actions">
            <ToolbarButton
              label={exportBusy ? "Exporting…" : "Export PDF"}
              icon={<FileDown size={16} />}
              variant="primary"
              aria-label="Export PDF"
              disabled={reportTableExportDisabled}
              onClick={() => void handleExportPdf()}
            />
            <ToolbarButton
              label="Report table (.xlsx)"
              icon={<FileSpreadsheet size={16} />}
              data-testid="export-report-table-xlsx"
              aria-label="Export report table as Excel"
              disabled={reportTableExportDisabled}
              onClick={() => void handleExportReportTableXlsx()}
            />
            <ToolbarButton
              label="Report table (.csv)"
              icon={<FileText size={16} />}
              data-testid="export-report-table-csv"
              aria-label="Export report table as CSV"
              disabled={reportTableExportDisabled}
              onClick={() => void handleExportReportTableCsv()}
            />
            <ToolbarButton
              label="Raw payments (.xlsx)"
              icon={<FileSpreadsheet size={16} />}
              data-testid="export-payments-xlsx"
              aria-label="Export raw payments as Excel"
              disabled={tabularExportDisabled}
              onClick={() => void handleExportPaymentsXlsx()}
            />
            <ToolbarButton
              label="Raw payments (.csv)"
              icon={<FileText size={16} />}
              data-testid="export-payments-csv"
              aria-label="Export raw payments as CSV"
              disabled={tabularExportDisabled}
              onClick={() => void handleExportPaymentsCsv()}
            />
            <ToolbarButton
              label="Year sheet (.xlsx)"
              icon={<FileSpreadsheet size={16} />}
              title="Full year, ignores account and category filters"
              data-testid="export-year-sheet-xlsx"
              aria-label="Year sheet (full year, ignores account/category filters) as Excel"
              disabled={tabularExportDisabled}
              onClick={() => void handleExportYearSheetXlsx()}
            />
            <ToolbarButton
              label="Year sheet (.csv)"
              icon={<FileText size={16} />}
              title="Full year, ignores account and category filters"
              data-testid="export-year-sheet-csv"
              aria-label="Year sheet (full year, ignores account/category filters) as CSV"
              disabled={tabularExportDisabled}
              onClick={() => void handleExportYearSheetCsv()}
            />
          </Toolbar>
        }
      />

      <Card title="Filters">
        <div className="reports-filters">
          <Field label="Report type">
            <Select
              value={reportTypeId}
              onChange={(event) => setReportTypeId(event.currentTarget.value as ReportTypeId)}
            >
              {REPORT_TYPES.map((report) => (
                <option key={report.id} value={report.id}>
                  {report.label}
                </option>
              ))}
            </Select>
          </Field>

          <Field label="Window preset">
            <Select
              value={windowPreset}
              onChange={(event) => setWindowPreset(event.currentTarget.value as WindowPreset)}
            >
              <option value="calendar-year">Calendar year</option>
              <option value="trailing-12">Trailing 12 months</option>
              <option value="all-time">All time</option>
              <option value="custom">Custom from/to</option>
            </Select>
          </Field>

          {windowPreset === "calendar-year" && (
            <Field label="Calendar year">
              <TextInput
                inputMode="numeric"
                autoComplete="off"
                value={String(calendarYear)}
                onChange={(event) => {
                  const next = Number.parseInt(event.currentTarget.value, 10);
                  if (Number.isInteger(next)) setCalendarYear(next);
                }}
              />
            </Field>
          )}

          {windowPreset === "custom" && (
            <>
              <Field label="Custom from date" error={fromError ?? orderError}>
                {(props) => <DateInput {...props} value={customFrom} onChange={setCustomFrom} />}
              </Field>
              <Field label="Custom to date" error={toError}>
                {(props) => <DateInput {...props} value={customTo} onChange={setCustomTo} />}
              </Field>
            </>
          )}

          <Field label="Account view">
            <Select
              value={viewValue}
              onChange={(event) => void handleViewChange(event.currentTarget.value)}
            >
              <optgroup label="Presets">
                {ACCOUNT_VIEW_PRESETS.map((preset) => (
                  <option key={preset.id} value={`preset:${preset.id}`}>
                    {preset.name}
                  </option>
                ))}
              </optgroup>
              {savedViews.length > 0 && (
                <optgroup label="Saved views">
                  {savedViews.map((view) => (
                    <option key={view.id} value={`saved:${view.id}`}>
                      {view.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </Select>
          </Field>

          <Field label="Account filter">
            <Select
              aria-busy={!entityListsReady}
              disabled={!entityListsReady}
              value={accountIdText}
              onChange={(event) => setAccountIdText(event.currentTarget.value)}
            >
              <option value="">All accounts</option>
              {accounts
                .filter(
                  (account) =>
                    showClosed || !account.archived || String(account.id) === accountIdText,
                )
                .map((account) => (
                  <option key={account.id} value={String(account.id)}>
                    {account.name}
                    {account.archived ? " (closed)" : ""}
                  </option>
                ))}
            </Select>
          </Field>

          <Field label="Category filter">
            <Select
              aria-busy={!entityListsReady}
              disabled={!entityListsReady}
              value={
                categorySelection === "all"
                  ? ""
                  : categorySelection === "uncategorized"
                    ? "__uncategorized__"
                    : String(categorySelection)
              }
              onChange={(event) => {
                const { value } = event.currentTarget;
                if (value === "") {
                  setCategorySelection("all");
                } else if (value === "__uncategorized__") {
                  setCategorySelection("uncategorized");
                } else {
                  setCategorySelection(Number.parseInt(value, 10));
                }
              }}
            >
              <option value="">All categories</option>
              <option value="__uncategorized__">Uncategorized</option>
              {categories
                .filter(
                  (category) =>
                    showClosed || !category.archived || category.id === categorySelection,
                )
                .map((category) => (
                  <option key={category.id} value={String(category.id)}>
                    {category.name}
                    {category.archived ? " (closed)" : ""}
                  </option>
                ))}
            </Select>
          </Field>

          <Checkbox
            label="Show closed accounts"
            checked={showClosed}
            onChange={(event) => setShowClosed(event.currentTarget.checked)}
          />
        </div>
      </Card>

      {viewNotice && (
        <InlineAlert tone="info">
          This view has no bank, card, loan or expense accounts, so reports are not limited by it.
        </InlineAlert>
      )}
      {viewError && <InlineAlert tone="error">{viewError}</InlineAlert>}
      {error && <InlineAlert tone="error">{error}</InlineAlert>}
      {exportError && (
        <InlineAlert tone="error" onDismiss={() => setExportError(null)}>
          {exportError}
        </InlineAlert>
      )}

      {loadState === "loading" && (
        <div className="reports-loading">
          <Spinner label="Loading report…" />
          <span className="reports-loading__text" aria-hidden="true">
            Loading report…
          </span>
        </div>
      )}

      {showEmpty && (
        <Card>
          <EmptyState
            title="No payments match the current filters for this period."
            description="Widen the window or clear the account, category and view filters."
            action={
              <Button variant="secondary" onClick={resetFilters}>
                Reset filters
              </Button>
            }
          />
        </Card>
      )}

      {hasRows && (
        <>
          <div className="reports-stats">
            <StatCard label="Total spend" value={<Money cents={totals.cents} />} />
            <StatCard label="Payments" value={totals.count} />
            <StatCard label={showPeriodColumn ? "Periods" : "Groups"} value={rows.length} />
          </div>
          <Card title={activeReport.label}>
            <div
              ref={chartContainerRef}
              className="reports-chart"
              aria-label={`${activeReport.label} chart: ${rows.length} ${showPeriodColumn ? "periods" : "groups"}, total ${formatReportDollars(totals.cents)}. Full data is in the Results table below.`}
              role="img"
            />
          </Card>
          <Card title="Results">
            <div ref={tagResultsTable}>
              <DataTable
                aria-label={`${activeReport.label} results`}
                columns={columns}
                rows={tableRows}
                getRowId={(row) => row.id}
                zebra
              />
            </div>
          </Card>
        </>
      )}
    </section>
  );
}
