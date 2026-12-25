/**
 * Business Reports "Expenses" tab: top categories chart, tables by category and payee, and the
 * transaction list with a "Not business" action per row (undoable from the message).
 *
 * Props: `repos`, `businessId` and `year` come from the page's shared state; `onOpenPage` links to
 * Business settings; the optional export functions are injected for tests.
 */
import { useAccountChangeSync } from "../../../../account-changes";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  DataTable,
  EmptyState,
  InlineAlert,
  Money,
  Select,
  Spinner,
  Toast,
  TOAST_LONG_DURATION_MS,
  type DataTableColumn,
} from "../../../../components";
import {
  businessExpenseReport,
  businessExpensesTable,
  getTransactionBusiness,
  listBusinesses,
  listBusinessAccounts,
  listCategoryBusiness,
  setCategoryBusiness,
  setTransactionBusiness,
  type BusinessExpenseReport,
  type CategoryBusinessRow,
  type BusinessExpenseRow,
  type ExpenseCategory,
  type FinanceGroup,
  type Repositories,
} from "../../../../core";
import { useBookReadOnly } from "../../../../book-access";
import type { BusinessPageProps } from "../../page-props";
import { buildExpenseChartOption, topExpenseBars } from "../../../../pages/report-charts";
import {
  businessNames,
  choiceLabel,
  choiceOptions,
  choiceToValue,
  rowLabel,
  valueToChoice,
  type BusinessNames,
} from "../category-business-label";
import { BusinessChart, type BusinessChartHandle } from "./BusinessChart";
import {
  buildReportPdfSpec,
  reportBaseName,
  reportExportErrorMessage,
  runReportExport,
  useGuardedLoad,
  type ExportFormat,
  type ReportExportDeps,
} from "./report-export";

export interface ExpensesTabProps extends ReportExportDeps {
  repos: Repositories;
  businessId: number;
  year: number;
  onOpenPage: BusinessPageProps["onOpenPage"];
  /** Changes when the page is shown again; the tab then reads the book again. */
  refreshKey?: number;
}

interface Loaded {
  report: BusinessExpenseReport;
  hasAccounts: boolean;
  /** A category rule points to this business. */
  hasCategories: boolean;
  categoryRows: ReadonlyMap<number, CategoryBusinessRow>;
  names: BusinessNames;
}

const SOURCE_WORDS: Record<BusinessExpenseRow["source"], string> = {
  category: "By category",
  account: "By account",
  override: "Chosen",
};

interface UndoNotice {
  message: string;
  undo: () => void;
}

const CATEGORY_TABLE = "Expenses by category";
const PAYEE_TABLE = "Expenses by payee";
const TXN_TABLE = "Expense transactions";

const categoryColumns: Array<DataTableColumn<ExpenseCategory>> = [
  { id: "category", header: "Category", cell: (r) => r.label },
  { id: "count", header: "Transactions", align: "end", cell: (r) => r.transaction_count },
  { id: "amount", header: "Amount", align: "end", cell: (r) => <Money cents={r.total_cents} /> },
];
const payeeColumns: Array<DataTableColumn<FinanceGroup>> = [
  { id: "payee", header: "Payee", cell: (r) => r.label },
  { id: "count", header: "Transactions", align: "end", cell: (r) => r.transaction_count },
  { id: "amount", header: "Amount", align: "end", cell: (r) => <Money cents={r.total_cents} /> },
];

export function ExpensesTab({
  repos,
  businessId,
  year,
  onOpenPage,
  refreshKey,
  ...exportDeps
}: ExpensesTabProps) {
  const load = useCallback(async (): Promise<Loaded> => {
    const [report, accounts, categoryList, businesses] = await Promise.all([
      businessExpenseReport(repos, businessId, year),
      listBusinessAccounts(repos, businessId),
      listCategoryBusiness(repos),
      listBusinesses(repos, { includeArchived: true }),
    ]);
    return {
      report,
      hasAccounts: accounts.length > 0,
      hasCategories: categoryList.some((r) => r.choice === businessId),
      categoryRows: new Map(categoryList.map((r) => [r.account_id, r])),
      names: businessNames(businesses),
    };
  }, [repos, businessId, year]);
  const { data, error, loading, refreshing, reload, hold, release } = useGuardedLoad(
    load,
    refreshKey,
  );
  // Changes made on other pages show here without reopening.
  useAccountChangeSync(() => void reload());
  const readOnly = useBookReadOnly();
  const chartRef = useRef<BusinessChartHandle | null>(null);
  const tabRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const selectRefs = useRef(new Map<number, HTMLSelectElement>());
  const pendingFocus = useRef<{ id: number; order: number[] } | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [message, setMessage] = useState<UndoNotice | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const report = data?.report ?? null;
  const bars = useMemo(
    () =>
      topExpenseBars(
        (report?.by_category ?? []).map((c) => ({ label: c.label, total_cents: c.total_cents })),
        8,
      ),
    [report],
  );
  // The chart's own width (rounded, so a resize rebuilds the option only in 40 px steps).
  const [chartBox, setChartBox] = useState<HTMLDivElement | null>(null);
  const [chartWidth, setChartWidth] = useState(900);
  useEffect(() => {
    if (chartBox === null || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const w = Math.round(chartBox.clientWidth / 40) * 40;
      if (w > 0) setChartWidth(w);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(chartBox);
    return () => observer.disconnect();
  }, [chartBox]);
  const buildOption = useMemo(
    () => (theme: Parameters<typeof buildExpenseChartOption>[1]) =>
      buildExpenseChartOption(bars, theme, chartWidth),
    [bars, chartWidth],
  );

  const markNotBusiness = async (row: BusinessExpenseRow) => {
    setActionError(null);
    hold();
    try {
      const before = await getTransactionBusiness(repos, row.transaction_id);
      // A second click before the list reloads must not make Undo restore "not business".
      if (before.override === null) {
        release();
        return;
      }
      setMessage(null);
      await setTransactionBusiness(repos, row.transaction_id, "none");
      const restore: "auto" | "none" | number =
        before.override === undefined
          ? "auto"
          : before.override === null
            ? "none"
            : before.override;
      setMessage({
        message: `Marked "${row.payee_label}" (${row.date}) as not business. The whole payment was marked, not only this line.`,
        undo: () => {
          setMessage(null);
          hold();
          void (async () => {
            try {
              await setTransactionBusiness(repos, row.transaction_id, restore);
              reload();
            } catch (e) {
              release();
              setActionError(reportExportErrorMessage(e));
            }
          })();
        },
      });
      reload();
    } catch (e) {
      release();
      setActionError(reportExportErrorMessage(e));
    }
  };

  const changeCategory = async (
    category: ExpenseCategory,
    row: CategoryBusinessRow,
    value: string,
  ) => {
    const choice = valueToChoice(value);
    if (readOnly || choice === row.choice) return;
    setActionError(null);
    hold();
    try {
      await setCategoryBusiness(repos, [{ account_id: row.account_id, choice }]);
    } catch (e) {
      release();
      setActionError(reportExportErrorMessage(e));
      return;
    }
    const names = data?.names ?? new Map();
    const focus = {
      id: row.account_id,
      order: (data?.report.by_category ?? []).map((c) => c.account_id),
    };
    pendingFocus.current = focus;
    setMessage({
      message: `Set ${category.label} to ${choiceLabel(choice, names)}.`,
      undo: () => {
        setMessage(null);
        hold();
        void (async () => {
          try {
            await setCategoryBusiness(repos, [{ account_id: row.account_id, choice: row.choice }]);
            pendingFocus.current = focus;
            reload();
          } catch (e) {
            release();
            setActionError(reportExportErrorMessage(e));
          }
        })();
      },
    });
    reload();
  };

  const categoryColumnsWithAction: Array<DataTableColumn<ExpenseCategory>> = [
    ...categoryColumns,
    {
      id: "setting",
      header: "Business setting",
      cell: (r) => {
        const row = data?.categoryRows.get(r.account_id);
        if (r.is_uncategorized || !row || !data) return null;
        const follows = row.choice === "auto" && row.inherited_from !== null;
        const hintId = `expenses-setting-hint-${r.account_id}`;
        return (
          <div className="business-reports__setting-cell">
            <Select
              className="business-reports__setting"
              aria-label={`Business setting for ${r.label}`}
              aria-describedby={follows ? hintId : undefined}
              ref={(el) => {
                if (el) selectRefs.current.set(r.account_id, el);
                else selectRefs.current.delete(r.account_id);
              }}
              value={choiceToValue(row.choice)}
              disabled={readOnly}
              title={readOnly ? "This book is read-only." : undefined}
              onChange={(e) => void changeCategory(r, row, e.target.value)}
            >
              {choiceOptions(data.names, row.choice).map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
            {follows ? (
              <span id={hintId} className="business-reports__setting-hint">
                {rowLabel(row, data.names, data.categoryRows)}
              </span>
            ) : null}
          </div>
        );
      },
    },
  ];

  const txnColumns: Array<DataTableColumn<BusinessExpenseRow>> = [
    { id: "date", header: "Date", cell: (r) => r.date },
    { id: "payee", header: "Payee", cell: (r) => r.payee_label },
    { id: "category", header: "Category", cell: (r) => r.category_label },
    { id: "check", header: "Check number", cell: (r) => r.check_number ?? "" },
    { id: "why", header: "Why it counts", cell: (r) => SOURCE_WORDS[r.source] },
    { id: "amount", header: "Amount", align: "end", cell: (r) => <Money cents={r.amount_cents} /> },
    {
      id: "action",
      header: "Action",
      cell: (r) => (
        <Button
          variant="secondary"
          size="sm"
          aria-label={`Not business: ${r.payee_label} ${r.date}`}
          onClick={() => void markNotBusiness(r)}
        >
          Not business
        </Button>
      ),
    },
  ];

  const runExport = async (format: ExportFormat) => {
    if (report === null) return;
    setExportError(null);
    setExportNotice(null);
    const table = businessExpensesTable(report);
    try {
      const path = await runReportExport(exportDeps, {
        format,
        baseName: reportBaseName(table.sheetName),
        table,
        buildPdf: () =>
          buildReportPdfSpec({
            title: "Business expenses",
            periodLabel: `Calendar year ${report.year}`,
            columnHeaders: ["Item", "Amount", "Transactions"],
            chartPngBytes: chartRef.current?.getPngBytes() ?? null,
            sections: [
              {
                heading: "By category",
                rows: report.by_category.map((c) => ({
                  label: c.label,
                  cents: c.total_cents,
                  count: c.transaction_count,
                })),
              },
              {
                heading: "By payee",
                rows: report.by_payee.map((p) => ({
                  label: p.label,
                  cents: p.total_cents,
                  count: p.transaction_count,
                })),
              },
              {
                heading: "Transactions",
                rows: report.rows.map((r) => ({
                  label: [
                    r.date,
                    r.payee_label,
                    r.category_label,
                    r.check_number ? `check\u00a0${r.check_number}` : "",
                  ]
                    .filter((part) => part !== "")
                    .join("  "),
                  cents: r.amount_cents,
                })),
              },
              {
                heading: "Total",
                rows: [{ label: "Total expenses", cents: report.total_cents }],
              },
            ],
          }),
      });
      if (path !== null) setExportNotice(`Exported ${table.sheetName} to ${path}.`);
    } catch (e) {
      setExportError(reportExportErrorMessage(e));
    }
  };

  // After a category change the row may be gone: focus the same row, the next one, or the heading.
  useEffect(() => {
    const pending = pendingFocus.current;
    if (pending === null || data === null || refreshing) return;
    pendingFocus.current = null;
    const shown = new Set(data.report.by_category.map((c) => c.account_id));
    const start = pending.order.indexOf(pending.id);
    const candidates = shown.has(pending.id) ? [pending.id] : pending.order.slice(start + 1);
    const target = candidates.find((id) => shown.has(id));
    if (target !== undefined) selectRefs.current.get(target)?.focus();
    else (headingRef.current ?? tabRef.current)?.focus();
  }, [data, refreshing]);

  const body = (): React.ReactNode => {
    if (error !== null) return null;
    if (loading || data === null || report === null) return <Spinner />;
    const noAccounts = !data.hasAccounts && !data.hasCategories;
    return (
      <>
        {noAccounts ? (
          <InlineAlert tone="warning">
            Expenses need business accounts, or categories marked as business. This business has
            neither yet, so only transactions you assign to it appear here. Choose its accounts in
            the Tax & accounts tab, or mark categories as business in the Categories tab, in
            Business settings.{" "}
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                onOpenPage("business-settings", { businessId, businessTab: "categories" })
              }
            >
              Open Business settings
            </Button>
          </InlineAlert>
        ) : null}
        {report.rows.length === 0 ? (
          noAccounts ? null : (
            <EmptyState
              title={`No business expenses in ${report.year}`}
              description="Expenses paid from this business's accounts appear here."
            />
          )
        ) : (
          <>
            {report.by_category.some((c) => c.is_uncategorized) ? (
              <InlineAlert tone="info">
                Some expenses are uncategorized. Categorize them for a precise report.
              </InlineAlert>
            ) : null}
            <p className="business-reports__total">
              Total expenses <Money cents={report.total_cents} />
            </p>
            <div ref={setChartBox}>
              <BusinessChart
                ref={chartRef}
                buildOption={buildOption}
                label="Top expense categories as horizontal bars, with the rest grouped as Other."
                tableName={CATEGORY_TABLE}
                rows={bars.length}
              />
            </div>
            <h3 className="business-reports__heading" tabIndex={-1} ref={headingRef}>
              By category
            </h3>
            <DataTable
              aria-label={CATEGORY_TABLE}
              columns={categoryColumnsWithAction}
              rows={report.by_category}
              getRowId={(r) => String(r.account_id)}
            />
            <h3 className="business-reports__heading">By payee</h3>
            <DataTable
              aria-label={PAYEE_TABLE}
              columns={payeeColumns}
              rows={report.by_payee}
              getRowId={(r) => r.key}
            />
            <h3 className="business-reports__heading">Transactions</h3>
            <DataTable
              aria-label={TXN_TABLE}
              columns={txnColumns}
              rows={report.rows}
              getRowId={(r) => `${r.transaction_id}:${report.rows.indexOf(r)}`}
            />
          </>
        )}
      </>
    );
  };

  return (
    <div className="business-reports__tab" tabIndex={-1} ref={tabRef}>
      <div className="business-reports__toolbar">
        <span />
        <div className="business-reports__actions">
          {(["csv", "xlsx", "pdf"] as const).map((f) => (
            <Button
              key={f}
              variant="secondary"
              size="sm"
              disabled={report === null || refreshing}
              onClick={() => void runExport(f)}
            >
              {f === "csv" ? "Export CSV" : f === "xlsx" ? "Export XLSX" : "Export PDF"}
            </Button>
          ))}
        </div>
      </div>
      {error !== null ? <InlineAlert tone="error">{error}</InlineAlert> : null}
      {actionError !== null ? (
        <InlineAlert tone="error" onDismiss={() => setActionError(null)}>
          {actionError}
        </InlineAlert>
      ) : null}
      {exportError !== null ? (
        <InlineAlert tone="error" onDismiss={() => setExportError(null)}>
          {exportError}
        </InlineAlert>
      ) : null}
      <Toast
        message={message?.message ?? null}
        durationMs={TOAST_LONG_DURATION_MS}
        action={message === null ? undefined : { label: "Undo", onClick: message.undo }}
        onDismiss={() => setMessage(null)}
      />
      <Toast
        message={exportNotice}
        durationMs={TOAST_LONG_DURATION_MS}
        onDismiss={() => setExportNotice(null)}
      />
      {body()}
    </div>
  );
}
