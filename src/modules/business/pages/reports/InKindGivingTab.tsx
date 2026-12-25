/**
 * Business Reports "In-kind giving" tab: donated invoice work for the year by nonprofit customer,
 * with hours, the personal and business split and linked out-of-pocket costs. A record of giving,
 * not a deductible contribution (IRS Publication 526).
 *
 * Props: `repos`, `businessId` and `year` come from the page's shared state; the optional export
 * functions are injected for tests.
 */
import { useCallback, useState } from "react";
import {
  Button,
  DataTable,
  EmptyState,
  InlineAlert,
  Money,
  Spinner,
  Toast,
  TOAST_LONG_DURATION_MS,
  type DataTableColumn,
} from "../../../../components";
import {
  formatHoursMilli,
  inKindGivingReport,
  inKindGivingReportTable,
  type InKindGivingRow,
  type Repositories,
} from "../../../../core";
import {
  reportBaseName,
  reportExportErrorMessage,
  runReportExport,
  useGuardedLoad,
  type ReportExportDeps,
} from "./report-export";

export interface InKindGivingTabProps extends ReportExportDeps {
  repos: Repositories;
  businessId: number;
  year: number;
  /** Changes when the page is shown again; the tab then reads the book again. */
  refreshKey?: number;
}

type Row = Omit<InKindGivingRow, "customer_id"> & { key: string };

const TABLE_NAME = "In-kind giving";

const columns: Array<DataTableColumn<Row>> = [
  { id: "customer", header: "Customer", cell: (r) => r.customer_name },
  { id: "donations", header: "Donations", align: "end", cell: (r) => r.donation_count },
  { id: "hours", header: "Hours", align: "end", cell: (r) => formatHoursMilli(r.hours_milli) },
  {
    id: "donated",
    header: "Donated value",
    align: "end",
    cell: (r) => <Money cents={r.donated_cents} />,
  },
  {
    id: "personal",
    header: "Personal",
    align: "end",
    cell: (r) => <Money cents={r.personal_cents} />,
  },
  {
    id: "business",
    header: "Business",
    align: "end",
    cell: (r) => <Money cents={r.business_cents} />,
  },
  {
    id: "out-of-pocket",
    header: "Out-of-pocket",
    align: "end",
    cell: (r) => <Money cents={r.out_of_pocket_cents} />,
  },
];

export function InKindGivingTab({
  repos,
  businessId,
  year,
  refreshKey,
  ...exportDeps
}: InKindGivingTabProps) {
  const load = useCallback(
    () => inKindGivingReport(repos, { business_id: businessId, year }),
    [repos, businessId, year],
  );
  const { data: report, error, loading, refreshing } = useGuardedLoad(load, refreshKey);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const runExport = async (format: "csv" | "xlsx") => {
    if (report === null) return;
    setExportError(null);
    setExportNotice(null);
    const table = inKindGivingReportTable(report);
    try {
      const path = await runReportExport(exportDeps, {
        format,
        baseName: `${reportBaseName(table.sheetName)}-${report.year}`,
        table,
      });
      if (path !== null) setExportNotice(`Exported ${table.sheetName} to ${path}.`);
    } catch (e) {
      setExportError(reportExportErrorMessage(e));
    }
  };

  const body = (): React.ReactNode => {
    if (error !== null) return null;
    if (loading || report === null) return <Spinner />;
    if (report.rows.length === 0) {
      return (
        <EmptyState
          title="No donated work this year"
          description="Use Donate on an issued invoice to record work you give to a nonprofit."
        />
      );
    }
    const rows: Row[] = [
      ...report.rows.map(({ customer_id, ...r }) => ({ ...r, key: String(customer_id) })),
      { key: "__total", customer_name: "Total", ...report.totals },
    ];
    return (
      <DataTable aria-label={TABLE_NAME} columns={columns} rows={rows} getRowId={(r) => r.key} />
    );
  };

  return (
    <div className="business-reports__tab">
      <div className="business-reports__toolbar">
        <p className="invoice-extras__hint">
          Donated services are a record of in-kind giving, not a deductible contribution (IRS
          Publication 526). Linked out-of-pocket costs are shown separately.
        </p>
        <div className="business-reports__actions">
          {(["csv", "xlsx"] as const).map((f) => (
            <Button
              key={f}
              variant="secondary"
              size="sm"
              disabled={report === null || report.rows.length === 0 || refreshing}
              onClick={() => void runExport(f)}
            >
              {f === "csv" ? "Export CSV" : "Export XLSX"}
            </Button>
          ))}
        </div>
      </div>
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
