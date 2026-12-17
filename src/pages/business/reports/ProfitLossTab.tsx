/**
 * Business Reports "Profit & loss" tab: figures, a monthly chart (income and expense bars with a
 * profit line), tables, notices and CSV, Excel and PDF export.
 *
 * Props (shared shape with the other report tabs): `repos`, `businessId`, `year`, `basis` and
 * `onBasisChange` come from the page's shared state; `onOpenPage` links to Business settings;
 * the optional export functions are injected for tests.
 */
import { useCallback, useMemo, useRef, useState } from "react";
import {
  Button,
  DataTable,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  Select,
  Spinner,
  Toast,
  TOAST_LONG_DURATION_MS,
  type DataTableColumn,
} from "../../../components";
import {
  businessProfitLoss,
  type AccountingBasis,
  type FinanceMonth,
  type IncomeLine,
  type ExpenseCategory,
  type Repositories,
} from "../../../core";
import type { BusinessPageProps } from "../../../modules/business/page-props";
import { buildProfitLossChartOption, formatReportDollars } from "../../report-charts";
import { BusinessChart, type BusinessChartHandle } from "./BusinessChart";
import {
  buildReportPdfSpec,
  reportBaseName,
  reportExportErrorMessage,
  profitLossExportTable,
  profitLossHasData,
  profitLossNotices,
  runReportExport,
  useGuardedLoad,
  type ExportFormat,
  type ReportExportDeps,
} from "./report-export";

export interface ProfitLossTabProps extends ReportExportDeps {
  repos: Repositories;
  businessId: number;
  year: number;
  basis: AccountingBasis;
  onBasisChange: (basis: AccountingBasis) => void;
  onOpenPage: BusinessPageProps["onOpenPage"];
  /** Changes when the page is shown again; the tab then reads the book again. */
  refreshKey?: number;
}

const BASIS_LINE: Record<AccountingBasis, string> = {
  cash: "Cash basis counts invoice income when the payment is received.",
  accrual: "Accrual basis counts invoice income when the invoice is issued, minus credit notes.",
};

const MONTH_TABLE = "Profit and loss by month";
const INCOME_TABLE = "Income by source";
const EXPENSE_TABLE = "Expenses by category";

const incomeColumns: Array<DataTableColumn<IncomeLine>> = [
  { id: "source", header: "Source", cell: (r) => r.label },
  { id: "amount", header: "Amount", align: "end", cell: (r) => <Money cents={r.total_cents} /> },
];
const expenseColumns: Array<DataTableColumn<ExpenseCategory>> = [
  { id: "category", header: "Category", cell: (r) => r.label },
  { id: "count", header: "Transactions", align: "end", cell: (r) => r.transaction_count },
  { id: "amount", header: "Amount", align: "end", cell: (r) => <Money cents={r.total_cents} /> },
];
const monthColumns: Array<DataTableColumn<FinanceMonth>> = [
  { id: "month", header: "Month", cell: (r) => r.month },
  { id: "income", header: "Income", align: "end", cell: (r) => <Money cents={r.income_cents} /> },
  {
    id: "expenses",
    header: "Expenses",
    align: "end",
    cell: (r) => <Money cents={r.expense_cents} />,
  },
  { id: "profit", header: "Profit", align: "end", cell: (r) => <Money cents={r.profit_cents} /> },
];

export function ProfitLossTab({
  repos,
  businessId,
  year,
  basis,
  onBasisChange,
  onOpenPage,
  refreshKey,
  ...exportDeps
}: ProfitLossTabProps) {
  const load = useCallback(
    () => businessProfitLoss(repos, businessId, { year, basis }),
    [repos, businessId, year, basis],
  );
  const { data: report, error, loading, refreshing } = useGuardedLoad(load, refreshKey);
  const chartRef = useRef<BusinessChartHandle | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const buildOption = useMemo(
    () => (theme: Parameters<typeof buildProfitLossChartOption>[1]) =>
      buildProfitLossChartOption(report?.months ?? [], theme),
    [report],
  );

  const runExport = async (format: ExportFormat) => {
    if (report === null) return;
    setExportError(null);
    setExportNotice(null);
    const table = profitLossExportTable(report);
    try {
      const path = await runReportExport(exportDeps, {
        format,
        baseName: reportBaseName(table.sheetName),
        table,
        buildPdf: () =>
          buildReportPdfSpec({
            title: "Profit and loss",
            periodLabel: `Calendar year ${report.year}, ${basis} basis`,
            columnHeaders: ["Line", "Amount"],
            chartPngBytes: chartRef.current?.getPngBytes() ?? null,
            sections: [
              {
                heading: "Summary",
                notes: [BASIS_LINE[basis], ...profitLossNotices(report)],
                rows: [
                  { label: "Total income", cents: report.income_cents },
                  { label: "Total expenses", cents: report.expense_cents },
                  {
                    label: report.profit_cents < 0 ? "Loss" : "Profit",
                    cents: report.profit_cents,
                  },
                ],
              },
              {
                heading: "Income by source",
                rows: report.income.map((l) => ({ label: l.label, cents: l.total_cents })),
              },
              {
                heading: "Expenses by category",
                rows: report.expenses.map((e) => ({
                  label: e.label,
                  cents: e.total_cents,
                })),
              },
              {
                heading: "Months (profit; income and expenses in the label)",
                rows: report.months.map((m) => ({
                  label: `${m.month}  income ${formatReportDollars(m.income_cents)}, expenses ${formatReportDollars(m.expense_cents)}`,
                  cents: m.profit_cents,
                })),
              },
            ],
          }),
      });
      if (path !== null) setExportNotice(`Exported ${table.sheetName} to ${path}.`);
    } catch (e) {
      setExportError(reportExportErrorMessage(e));
    }
  };

  const body = (): React.ReactNode => {
    if (error !== null) return null;
    if (loading || report === null) return <Spinner />;
    const noAccounts = !report.has_business_accounts && !report.has_business_categories;
    const settingsLink = (
      <Button
        variant="secondary"
        size="sm"
        onClick={() => onOpenPage("business-settings", { businessId, businessTab: "categories" })}
      >
        Open Business settings
      </Button>
    );
    const hasData = profitLossHasData(report);
    return (
      <>
        {noAccounts ? (
          <InlineAlert tone="warning">
            Expenses need business accounts, or categories marked as business. This business has
            neither yet, so only invoice income and transactions you assign to it are counted.
            Choose its accounts in the Tax & accounts tab, or mark categories as business in the
            Categories tab, in Business settings. {settingsLink}
          </InlineAlert>
        ) : null}
        {!hasData ? (
          noAccounts ? null : (
            <EmptyState
              title={`No business activity in ${report.year}`}
              description="Income and expenses appear here once the business has invoices or transactions in this year."
            />
          )
        ) : (
          <>
            {profitLossNotices(report).map((n) => (
              <InlineAlert key={n} tone="info">
                {n}
              </InlineAlert>
            ))}
            <dl className="business-reports__figures" aria-label="Profit and loss figures">
              <div>
                <dt>Income</dt>
                <dd>
                  <Money cents={report.income_cents} />
                </dd>
              </div>
              <div>
                <dt>Expenses</dt>
                <dd>
                  <Money cents={report.expense_cents} />
                </dd>
              </div>
              <div>
                <dt>{report.profit_cents < 0 ? "Loss" : "Profit"}</dt>
                <dd>
                  <Money cents={report.profit_cents} />
                </dd>
              </div>
            </dl>
            <BusinessChart
              ref={chartRef}
              buildOption={buildOption}
              label="Monthly income and expenses as bars, with profit as a line."
              tableName={MONTH_TABLE}
            />
            <h3 className="business-reports__heading">{INCOME_TABLE}</h3>
            <DataTable
              aria-label={INCOME_TABLE}
              columns={incomeColumns}
              rows={report.income}
              getRowId={(r) => r.key}
              emptyState="No income this year."
            />
            <h3 className="business-reports__heading">{EXPENSE_TABLE}</h3>
            <DataTable
              aria-label={EXPENSE_TABLE}
              columns={expenseColumns}
              rows={report.expenses}
              getRowId={(r) => String(r.account_id)}
              emptyState="No expenses this year."
            />
            <h3 className="business-reports__heading">By month</h3>
            <DataTable
              aria-label={MONTH_TABLE}
              columns={monthColumns}
              rows={report.months}
              getRowId={(r) => r.month}
            />
          </>
        )}
      </>
    );
  };

  return (
    <div className="business-reports__tab">
      <div className="business-reports__toolbar">
        <Field label="Basis">
          <Select value={basis} onChange={(e) => onBasisChange(e.target.value as AccountingBasis)}>
            <option value="cash">Cash</option>
            <option value="accrual">Accrual</option>
          </Select>
        </Field>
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
      <p className="business-reports__basis-line">{BASIS_LINE[basis]}</p>
      {error !== null ? <InlineAlert tone="error">{error}</InlineAlert> : null}
      {exportError !== null ? (
        <InlineAlert tone="error" onDismiss={() => setExportError(null)}>
          {exportError}
        </InlineAlert>
      ) : null}
      <Toast
        message={exportNotice}
        durationMs={TOAST_LONG_DURATION_MS}
        onDismiss={() => setExportNotice(null)}
      />
      {body()}
    </div>
  );
}
