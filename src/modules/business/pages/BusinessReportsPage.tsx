/**
 * Business Reports: revenue (invoiced vs collected), in-kind giving (donated invoices), 1099 reconciliation, year-end income and the
 * tracker export layout for the active business. All data comes from `src/core`; money is integer
 * cents. No tax-file export: ledger tax-line codes do not cover invoice income.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import {
  Button,
  DataTable,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  PageHeader,
  Select,
  Spinner,
  TabPanel,
  Tabs,
  TextInput,
  type DataTableColumn,
  type TabItem,
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../../../components";
import {
  businessActivityYears,
  formatYearEndIncomeCsv,
  incomeSummaryTable,
  listInvoices,
  parseMoneyToCents,
  reconcile1099,
  reconcile1099Table,
  reportTableToCsv,
  revenueReport,
  revenueReportTable,
  set1099Reported,
  trackerExportRows,
  trackerExportTable,
  yearEndIncomeSummary,
  type AccountingBasis,
  type BusinessReportTable,
  type Reconcile1099Report,
  type Reconcile1099Row,
  type RevenueGroupBy,
  type RevenueReport,
  type RevenueRow,
  type TrackerExport,
  type TrackerExportRow,
  type YearEndIncomeSummary,
} from "../../../core";
import { formatCents } from "../../../ui-format";
import { exportReportCsv } from "../../../report-csv";
import { exportReportXlsx, type ReportXlsxSpec } from "../../../report-xlsx";
import type { BusinessPageProps } from "../page-props";
import type { ReportPdfSpec } from "../../../report-pdf";
import { useShownAgain } from "../../../use-shown-again";
import { BusinessPicker } from "./BusinessPicker";
import { ExpensesTab } from "./reports/ExpensesTab";
import { InKindGivingTab } from "./reports/InKindGivingTab";
import { ProfitLossTab } from "./reports/ProfitLossTab";
import { TaxTab } from "./reports/TaxTab";

export interface BusinessReportsPageProps extends BusinessPageProps {
  /** Injectable clock for tests; defaults to `new Date()`. */
  asOfDate?: Date;
  pickSavePath?: (defaultPath: string) => Promise<string | null>;
  exportReportCsvFn?: (path: string, content: string) => Promise<void>;
  exportReportXlsxFn?: (path: string, spec: ReportXlsxSpec) => Promise<void>;
  exportReportPdfFn?: (path: string, spec: ReportPdfSpec) => Promise<void>;
  writeTxfFileFn?: (path: string, contents: string) => Promise<void>;
}

type TabKey =
  "profit-loss" | "expenses" | "tax" | "revenue" | "in-kind" | "1099" | "year-end" | "tracker";

/** Tabs that load their own data (the rest load through this page). */
const SELF_LOADING: ReadonlySet<string> = new Set(["profit-loss", "expenses", "tax", "in-kind"]);

const TABS: TabItem[] = [
  { id: "profit-loss", label: "Profit & loss" },
  { id: "expenses", label: "Expenses" },
  { id: "tax", label: "Tax" },
  { id: "revenue", label: "Revenue" },
  { id: "in-kind", label: "In-kind giving" },
  { id: "1099", label: "1099" },
  { id: "year-end", label: "Year-End Income" },
  { id: "tracker", label: "Tracker export" },
];
const ID_PREFIX = "business-reports";

type View =
  | { kind: "revenue"; report: RevenueReport }
  | { kind: "1099"; report: Reconcile1099Report }
  | { kind: "year-end"; summary: YearEndIncomeSummary }
  | { kind: "tracker"; layout: TrackerExport };

function errorMessage(e: unknown): string {
  if (typeof e === "object" && e !== null && "kind" in e && "message" in e) {
    const typed = e as { kind: string; message: string; path?: string };
    return typed.path !== undefined
      ? `Could not write file to ${typed.path}: ${typed.message}`
      : typed.message;
  }
  return e instanceof Error ? e.message : String(e);
}

async function pickPath(
  pick: BusinessReportsPageProps["pickSavePath"],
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

const revenueColumns = (first: string): Array<DataTableColumn<RevenueRow>> => [
  { id: "label", header: first, cell: (r) => r.label },
  {
    id: "invoiced",
    header: "Invoiced",
    align: "end",
    cell: (r) => <Money cents={r.invoiced_cents} />,
  },
  {
    id: "credited",
    header: "Credited",
    align: "end",
    cell: (r) => <Money cents={r.credited_cents} />,
  },
  {
    id: "net",
    header: "Net invoiced",
    align: "end",
    cell: (r) => <Money cents={r.net_invoiced_cents} />,
  },
  {
    id: "collected",
    header: "Collected",
    align: "end",
    cell: (r) => <Money cents={r.collected_cents} />,
  },
];

const trackerColumns: Array<DataTableColumn<TrackerExportRow & { rowKey: string }>> = [
  { id: "date", header: "Invoice date", cell: (r) => r.invoice_date ?? "" },
  { id: "amount", header: "Amount", align: "end", cell: (r) => <Money cents={r.amount_cents} /> },
  { id: "number", header: "Invoice #", cell: (r) => r.number ?? "" },
  { id: "paid", header: "Paid date", cell: (r) => r.paid_date ?? "" },
  {
    id: "deposit",
    header: "Deposit",
    align: "end",
    cell: (r) => (r.deposit_cents === null ? "" : <Money cents={r.deposit_cents} />),
  },
];

export function BusinessReportsPage({
  repos,
  onOpenPage,
  asOfDate,
  pickSavePath,
  exportReportCsvFn = exportReportCsv,
  exportReportXlsxFn = exportReportXlsx,
  exportReportPdfFn,
  writeTxfFileFn,
}: BusinessReportsPageProps) {
  const defaultYear = (asOfDate ?? new Date()).getFullYear();
  const [businessId, setBusinessId] = useState<number | null>(null);
  const [year, setYear] = useState(defaultYear);
  const [yearOptions, setYearOptions] = useState<number[]>([defaultYear]);
  const [tab, setTab] = useState<TabKey>("profit-loss");
  const [basis, setBasis] = useState<AccountingBasis>("cash");
  const [groupBy, setGroupBy] = useState<RevenueGroupBy>("month");
  const [view, setView] = useState<View | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  // Bumped when the page is shown again (it stays mounted behind other tabs): every tab reads the
  // book again, keeping what is on screen until the fresh figures arrive.
  const [shownKey, setShownKey] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const rootRef = useRef<HTMLElement>(null);
  useShownAgain(rootRef, () => setShownKey((k) => k + 1));
  const lastLoad = useRef("");
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [rowErrors, setRowErrors] = useState<Record<number, string>>({});
  const requestId = useRef(0);
  const pendingNotice = useRef<string | null>(null);

  useEffect(() => {
    if (businessId === null) return;
    let cancelled = false;
    void Promise.all([
      listInvoices(repos, { business_id: businessId }),
      businessActivityYears(repos, businessId),
    ])
      .then(([invoices, activityYears]) => {
        if (cancelled) return;
        const years = new Set<number>([defaultYear, ...activityYears]);
        for (const inv of invoices) {
          const y = inv.issue_date === null ? NaN : Number(inv.issue_date.slice(0, 4));
          if (Number.isInteger(y)) years.add(y);
        }
        setYearOptions([...years].sort((a, b) => b - a));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [repos, businessId, defaultYear, shownKey]);

  useEffect(() => {
    if (businessId === null) return;
    // The Profit & loss, Expenses, Tax and In-kind giving tabs load their own data.
    if (SELF_LOADING.has(tab)) {
      lastLoad.current = "";
      setError(null);
      return;
    }
    const id = ++requestId.current;
    // Shown again with nothing else changed: read again without blanking what is on screen.
    const signature = `${businessId}:${year}:${tab}:${groupBy}:${reloadKey}`;
    const silent = lastLoad.current === signature;
    lastLoad.current = signature;
    if (silent) setRefreshing(true);
    else {
      setRefreshing(false);
      setLoading(true);
      setError(null);
    }
    void (async () => {
      try {
        let next: View;
        if (tab === "revenue") {
          next = {
            kind: "revenue",
            report: await revenueReport(repos, businessId, { year, groupBy }),
          };
        } else if (tab === "1099") {
          next = { kind: "1099", report: await reconcile1099(repos, businessId, year) };
        } else if (tab === "year-end") {
          next = { kind: "year-end", summary: await yearEndIncomeSummary(repos, businessId, year) };
        } else {
          next = { kind: "tracker", layout: await trackerExportRows(repos, businessId, year) };
        }
        if (id !== requestId.current) return;
        setView(next);
        setLoading(false);
        setRefreshing(false);
        if (pendingNotice.current !== null) {
          setNotice(pendingNotice.current);
          pendingNotice.current = null;
        }
      } catch (e) {
        if (id !== requestId.current) return;
        lastLoad.current = "";
        setView(null);
        setLoading(false);
        setRefreshing(false);
        pendingNotice.current = null;
        setError(errorMessage(e));
      }
    })();
    return () => {
      // A superseded request must never commit (stale-response guard).
      if (requestId.current === id) requestId.current += 1;
    };
  }, [repos, businessId, year, tab, groupBy, reloadKey, shownKey]);

  const resetMessages = useCallback(() => {
    setNotice(null);
    setExportError(null);
    setExportNotice(null);
    pendingNotice.current = null;
  }, []);

  const commit1099 = useCallback(
    async (row: Reconcile1099Row) => {
      const draft = drafts[row.customer_id];
      if (draft === undefined || businessId === null) return;
      const trimmed = draft.trim();
      let cents: number | null = null;
      if (trimmed !== "") {
        cents = parseMoneyToCents(trimmed);
        if (cents === null || cents < 0) {
          setRowErrors((prev) => ({
            ...prev,
            [row.customer_id]: "Enter a non-negative amount such as 600.00",
          }));
          return;
        }
      }
      setRowErrors((prev) => {
        const rest = { ...prev };
        delete rest[row.customer_id];
        return rest;
      });
      if (cents === row.reported_cents) {
        setDrafts((prev) => {
          const rest = { ...prev };
          delete rest[row.customer_id];
          return rest;
        });
        return;
      }
      setNotice(null);
      try {
        await set1099Reported(repos, row.customer_id, year, cents);
        pendingNotice.current = `Saved 1099 amount for ${row.customer_name}.`;
        setDrafts((prev) => {
          const rest = { ...prev };
          delete rest[row.customer_id];
          return rest;
        });
        setReloadKey((k) => k + 1);
      } catch (e) {
        setRowErrors((prev) => ({ ...prev, [row.customer_id]: errorMessage(e) }));
      }
    },
    [drafts, repos, year, businessId],
  );

  const runExport = useCallback(
    async (table: BusinessReportTable, format: "csv" | "xlsx", csvOverride?: string) => {
      setExportError(null);
      setExportNotice(null);
      const base = `${table.sheetName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${year}`;
      try {
        const path = await pickPath(pickSavePath, `${base}.${format}`, format);
        if (path === null) return;
        if (format === "csv") {
          await exportReportCsvFn(path, csvOverride ?? reportTableToCsv(table));
        } else {
          await exportReportXlsxFn(path, table);
        }
        setExportNotice(`Exported ${table.sheetName} to ${path}.`);
      } catch (e) {
        setExportError(errorMessage(e));
      }
    },
    [pickSavePath, exportReportCsvFn, exportReportXlsxFn, year],
  );

  const columns1099: Array<DataTableColumn<Reconcile1099Row>> = useMemo(
    () => [
      { id: "customer", header: "Customer", cell: (r) => r.customer_name },
      {
        id: "reported",
        header: "Reported",
        align: "end",
        cell: (r) => (
          <div className="business-reports__reported">
            <TextInput
              autoComplete="off"
              aria-label={`Reported 1099 amount for ${r.customer_name}`}
              inputMode="decimal"
              value={
                drafts[r.customer_id] ??
                (r.reported_cents === null
                  ? ""
                  : formatCents(r.reported_cents, { currency: false }))
              }
              onChange={(e) => {
                const text = e.target.value;
                setDrafts((prev) => ({ ...prev, [r.customer_id]: text }));
              }}
              onBlur={() => void commit1099(r)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void commit1099(r);
                }
              }}
            />
            {rowErrors[r.customer_id] !== undefined ? (
              <span role="alert" className="business-reports__row-error">
                {rowErrors[r.customer_id]}
              </span>
            ) : null}
          </div>
        ),
      },
      {
        id: "collected",
        header: "Collected",
        align: "end",
        cell: (r) => <Money cents={r.collected_cents} />,
      },
      {
        id: "difference",
        header: "Difference",
        align: "end",
        cell: (r) =>
          r.difference_cents === null ? (
            ""
          ) : r.difference_cents !== 0 ? (
            <span className="business-reports__mismatch">
              <Money cents={r.difference_cents} /> Mismatch
            </span>
          ) : (
            <Money cents={0} />
          ),
      },
    ],
    [drafts, rowErrors, commit1099],
  );

  const exportButtons = (table: BusinessReportTable, csvOverride?: string) => (
    <div className="business-reports__actions">
      <Button
        variant="secondary"
        size="sm"
        disabled={refreshing}
        onClick={() => void runExport(table, "csv", csvOverride)}
      >
        Export CSV
      </Button>
      <Button
        variant="secondary"
        size="sm"
        disabled={refreshing}
        onClick={() => void runExport(table, "xlsx")}
      >
        Export XLSX
      </Button>
    </div>
  );

  const renderBody = (): React.ReactNode => {
    if (loading || view === null || view.kind !== tab) {
      return error === null ? <Spinner /> : null;
    }
    if (view.kind === "revenue") {
      const { report } = view;
      const hasData = report.rows.some(
        (r) => r.invoiced_cents !== 0 || r.credited_cents !== 0 || r.collected_cents !== 0,
      );
      if (!hasData) return <EmptyState title="No revenue for this year" />;
      const totalsRow: RevenueRow = { key: "__total", label: "Total", ...report.totals };
      return (
        <>
          <div className="business-reports__toolbar">
            {exportButtons(revenueReportTable(report))}
          </div>
          <DataTable
            aria-label="Revenue"
            columns={revenueColumns(groupBy === "month" ? "Month" : "Customer")}
            rows={[...report.rows, totalsRow]}
            getRowId={(r) => r.key}
          />
        </>
      );
    }
    if (view.kind === "1099") {
      const { report } = view;
      if (report.rows.length === 0) return <EmptyState title="No 1099 data for this year" />;
      return (
        <>
          <div className="business-reports__toolbar">
            {exportButtons(reconcile1099Table(report))}
          </div>
          <DataTable
            aria-label="1099 reconciliation"
            columns={columns1099}
            rows={report.rows}
            getRowId={(r) => String(r.customer_id)}
          />
          <p className="business-reports__total">
            Total reported <Money cents={report.totals.reported_cents} />, collected{" "}
            <Money cents={report.totals.collected_cents} />, difference{" "}
            <Money cents={report.totals.difference_cents} />
          </p>
        </>
      );
    }
    if (view.kind === "year-end") {
      const { summary } = view;
      if (summary.rows.length === 0) return <EmptyState title="No income collected this year" />;
      return (
        <>
          <div className="business-reports__toolbar">
            {exportButtons(incomeSummaryTable(summary), formatYearEndIncomeCsv(summary))}
          </div>
          <DataTable
            aria-label="Year-end income"
            columns={[
              { id: "customer", header: "Customer", cell: (r) => r.customer_name },
              { id: "payments", header: "Payments", align: "end", cell: (r) => r.payment_count },
              {
                id: "collected",
                header: "Collected",
                align: "end",
                cell: (r) => <Money cents={r.collected_cents} />,
              },
            ]}
            rows={summary.rows}
            getRowId={(r) => String(r.customer_id)}
          />
          <p className="business-reports__total">
            Total collected <Money cents={summary.total_cents} />
          </p>
        </>
      );
    }
    const { layout } = view;
    if (layout.rows.length === 0) return <EmptyState title="No invoices for this year" />;
    return (
      <>
        <div className="business-reports__toolbar">
          <div className="business-reports__actions">
            <Button
              variant="secondary"
              size="sm"
              disabled={refreshing}
              onClick={() => void runExport(trackerExportTable(layout), "xlsx")}
            >
              Export XLSX
            </Button>
          </div>
        </div>
        <DataTable
          aria-label="Tracker export preview"
          columns={trackerColumns}
          rows={layout.rows.map((r, i) => ({ ...r, rowKey: String(i) }))}
          getRowId={(r) => r.rowKey}
        />
        <p className="business-reports__total">
          Year total invoiced <Money cents={layout.total_invoiced_cents} />, deposited{" "}
          <Money cents={layout.total_deposited_cents} />, unpaid{" "}
          <Money cents={layout.unpaid_cents} />
        </p>
      </>
    );
  };

  return (
    <section ref={rootRef} className="page business-reports">
      <PageHeader title="Business Reports" />
      <div className="business-reports__header">
        <BusinessPicker repos={repos} value={businessId} onChange={setBusinessId} />
        <Field label="Year">
          <Select
            value={String(year)}
            onChange={(e) => {
              resetMessages();
              setYear(Number(e.target.value));
            }}
          >
            {(yearOptions.includes(year) ? yearOptions : [year, ...yearOptions]).map((y) => (
              <option key={y} value={String(y)}>
                {y}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <Tabs
        aria-label="Business report"
        idPrefix={ID_PREFIX}
        tabs={TABS}
        selectedId={tab}
        onSelect={(id) => {
          resetMessages();
          setTab(id as TabKey);
        }}
      />
      {error !== null ? (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      ) : null}
      {exportError !== null ? (
        <InlineAlert tone="error" onDismiss={() => setExportError(null)}>
          {exportError}
        </InlineAlert>
      ) : null}
      <Toast
        message={notice}
        durationMs={/\d/.test(notice ?? "") ? TOAST_LONG_DURATION_MS : undefined}
        onDismiss={() => setNotice(null)}
      />
      <Toast
        message={exportNotice}
        durationMs={TOAST_LONG_DURATION_MS}
        onDismiss={() => setExportNotice(null)}
      />
      {TABS.map((t) => (
        <TabPanel key={t.id} idPrefix={ID_PREFIX} id={t.id} selected={t.id === tab}>
          {t.id === "profit-loss" && businessId !== null ? (
            <ProfitLossTab
              repos={repos}
              businessId={businessId}
              year={year}
              basis={basis}
              onBasisChange={setBasis}
              onOpenPage={onOpenPage}
              refreshKey={shownKey}
              pickSavePath={pickSavePath}
              exportReportCsvFn={exportReportCsvFn}
              exportReportXlsxFn={exportReportXlsxFn}
              exportReportPdfFn={exportReportPdfFn}
            />
          ) : null}
          {t.id === "expenses" && businessId !== null ? (
            <ExpensesTab
              repos={repos}
              businessId={businessId}
              year={year}
              onOpenPage={onOpenPage}
              refreshKey={shownKey}
              pickSavePath={pickSavePath}
              exportReportCsvFn={exportReportCsvFn}
              exportReportXlsxFn={exportReportXlsxFn}
              exportReportPdfFn={exportReportPdfFn}
            />
          ) : null}
          {t.id === "tax" && businessId !== null ? (
            <TaxTab
              repos={repos}
              businessId={businessId}
              year={year}
              basis={basis}
              onBasisChange={setBasis}
              onOpenPage={onOpenPage}
              refreshKey={shownKey}
              pickSavePath={pickSavePath}
              exportReportCsvFn={exportReportCsvFn}
              exportReportXlsxFn={exportReportXlsxFn}
              exportReportPdfFn={exportReportPdfFn}
              writeTxfFileFn={writeTxfFileFn}
            />
          ) : null}
          {t.id === "in-kind" && businessId !== null ? (
            <InKindGivingTab
              repos={repos}
              businessId={businessId}
              year={year}
              refreshKey={shownKey}
              pickSavePath={pickSavePath}
              exportReportCsvFn={exportReportCsvFn}
              exportReportXlsxFn={exportReportXlsxFn}
            />
          ) : null}
          {t.id === "revenue" ? (
            <div className="business-reports__toolbar">
              <Field label="Group by">
                <Select
                  value={groupBy}
                  onChange={(e) => {
                    resetMessages();
                    setGroupBy(e.target.value as RevenueGroupBy);
                  }}
                >
                  <option value="month">Month</option>
                  <option value="customer">Customer</option>
                </Select>
              </Field>
            </div>
          ) : null}
          {SELF_LOADING.has(t.id) ? null : renderBody()}
        </TabPanel>
      ))}
    </section>
  );
}
