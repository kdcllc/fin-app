/** Business reports: revenue, 1099 reconciliation, year-end income, tracker export. */
import type {
  Reconcile1099Report,
  Reconcile1099Row,
  RevenueGroupBy,
  RevenueReport,
  RevenueRow,
  TrackerExport,
  TrackerExportRow,
  YearEndIncomeSummary,
} from "./business-types";
import { getBusiness, getCustomer } from "./businesses";
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import { formatCentsDecimal } from "../report-queries";
import type { PeriodAmountRow } from "./repositories/business-reports";

/** Cell shapes mirror `ReportXlsxSpec` (src/report-xlsx.ts); core must not import `src/*.ts`. */
export type BusinessReportCell =
  | { kind: "text"; value: string }
  | { kind: "date"; iso: string }
  | { kind: "cents"; amountCents: number }
  | { kind: "integer"; value: number };

export interface BusinessReportTable {
  sheetName: string;
  headers: string[];
  rows: { cells: BusinessReportCell[] }[];
}

function assertYear(year: number): void {
  if (!Number.isInteger(year) || year < 1900 || year > 2200) {
    throw new ValidationError("year must be an integer between 1900 and 2200");
  }
}

async function requireBusinessId(repos: Repositories, businessId: number): Promise<void> {
  if (!(await getBusiness(repos, businessId))) {
    throw new ValidationError(`business ${businessId} does not exist`);
  }
}

const byName = (a: { customer_name: string }, b: { customer_name: string }): number =>
  a.customer_name.localeCompare(b.customer_name);

const sum = (values: number[]): number => values.reduce((acc, v) => acc + v, 0);

// ---------------------------------------------------------------- revenue

function emptyRow(key: string, label: string): RevenueRow {
  return {
    key,
    label,
    invoiced_cents: 0,
    credited_cents: 0,
    net_invoiced_cents: 0,
    collected_cents: 0,
  };
}

export async function revenueReport(
  repos: Repositories,
  businessId: number,
  opts: { year: number; groupBy: RevenueGroupBy },
): Promise<RevenueReport> {
  assertYear(opts.year);
  await requireBusinessId(repos, businessId);
  const { year, groupBy } = opts;
  const [invoiced, credited, collected] = await Promise.all([
    repos.businessReports.listIssuedByMonth(businessId, year, "invoice"),
    repos.businessReports.listIssuedByMonth(businessId, year, "credit_note"),
    repos.businessReports.listPaymentsByMonth(businessId, year),
  ]);

  const rows = new Map<string, RevenueRow>();
  if (groupBy === "month") {
    for (let m = 1; m <= 12; m += 1) {
      const key = `${year}-${String(m).padStart(2, "0")}`;
      rows.set(key, emptyRow(key, key));
    }
  }
  const fold = (
    source: PeriodAmountRow[],
    field: "invoiced_cents" | "credited_cents" | "collected_cents",
  ): void => {
    for (const item of source) {
      const key = groupBy === "month" ? item.month : String(item.customer_id);
      const label = groupBy === "month" ? item.month : item.customer_name;
      const row = rows.get(key) ?? emptyRow(key, label);
      row[field] += item.cents;
      rows.set(key, row);
    }
  };
  fold(invoiced, "invoiced_cents");
  fold(credited, "credited_cents");
  fold(collected, "collected_cents");

  const list = [...rows.values()];
  for (const row of list) row.net_invoiced_cents = row.invoiced_cents - row.credited_cents;
  if (groupBy === "customer") list.sort((a, b) => a.label.localeCompare(b.label));
  const invoicedTotal = sum(list.map((r) => r.invoiced_cents));
  const creditedTotal = sum(list.map((r) => r.credited_cents));
  return {
    business_id: businessId,
    year,
    group_by: groupBy,
    rows: list,
    totals: {
      invoiced_cents: invoicedTotal,
      credited_cents: creditedTotal,
      net_invoiced_cents: invoicedTotal - creditedTotal,
      collected_cents: sum(list.map((r) => r.collected_cents)),
    },
  };
}

// ---------------------------------------------------------------- 1099

export async function set1099Reported(
  repos: Repositories,
  customerId: number,
  year: number,
  reportedCents: number | null,
): Promise<void> {
  assertYear(year);
  if (reportedCents !== null && (!Number.isInteger(reportedCents) || reportedCents < 0)) {
    throw new ValidationError("reported amount must be a non-negative integer number of cents");
  }
  if (!(await getCustomer(repos, customerId))) {
    throw new ValidationError(`customer ${customerId} does not exist`);
  }
  if (reportedCents === null) {
    await repos.businessReports.delete1099(customerId, year);
  } else {
    await repos.businessReports.upsert1099(customerId, year, reportedCents);
  }
}

export async function reconcile1099(
  repos: Repositories,
  businessId: number,
  year: number,
): Promise<Reconcile1099Report> {
  assertYear(year);
  await requireBusinessId(repos, businessId);
  const [reported, collected] = await Promise.all([
    repos.businessReports.list1099(businessId, year),
    repos.businessReports.listCollectedByCustomer(businessId, year),
  ]);
  const byCustomer = new Map<number, Reconcile1099Row>();
  for (const item of reported) {
    byCustomer.set(item.customer_id, {
      customer_id: item.customer_id,
      customer_name: item.customer_name,
      reported_cents: item.reported_cents,
      collected_cents: 0,
      difference_cents: null,
    });
  }
  for (const item of collected) {
    if (item.collected_cents <= 0) continue;
    const row = byCustomer.get(item.customer_id) ?? {
      customer_id: item.customer_id,
      customer_name: item.customer_name,
      reported_cents: null,
      collected_cents: 0,
      difference_cents: null,
    };
    row.collected_cents = item.collected_cents;
    byCustomer.set(item.customer_id, row);
  }
  const rows = [...byCustomer.values()].sort(byName);
  for (const row of rows) {
    row.difference_cents =
      row.reported_cents === null ? null : row.reported_cents - row.collected_cents;
  }
  return {
    business_id: businessId,
    year,
    rows,
    totals: {
      reported_cents: sum(rows.map((r) => r.reported_cents ?? 0)),
      collected_cents: sum(rows.map((r) => r.collected_cents)),
      difference_cents: sum(rows.map((r) => r.difference_cents ?? 0)),
    },
  };
}

// ---------------------------------------------------------------- year-end income

export async function yearEndIncomeSummary(
  repos: Repositories,
  businessId: number,
  year: number,
): Promise<YearEndIncomeSummary> {
  // No TXF export: txf.ts emits only account tax-line codes; no Schedule C gross receipts code exists for invoices.
  assertYear(year);
  await requireBusinessId(repos, businessId);
  const collected = await repos.businessReports.listCollectedByCustomer(businessId, year);
  const rows = collected
    .filter((item) => item.collected_cents > 0)
    .map((item) => ({
      customer_id: item.customer_id,
      customer_name: item.customer_name,
      collected_cents: item.collected_cents,
      payment_count: item.payment_count,
    }))
    .sort(byName);
  return {
    business_id: businessId,
    year,
    rows,
    total_cents: sum(rows.map((r) => r.collected_cents)),
  };
}

export function formatYearEndIncomeCsv(summary: YearEndIncomeSummary): string {
  return reportTableToCsv(incomeSummaryTable(summary));
}

// ---------------------------------------------------------------- tracker layout

const naturalCompare = (a: string | null, b: string | null): number =>
  (a ?? "").localeCompare(b ?? "", undefined, { numeric: true });

export async function trackerExportRows(
  repos: Repositories,
  businessId: number,
  year: number,
): Promise<TrackerExport> {
  assertYear(year);
  await requireBusinessId(repos, businessId);
  const invoices = (await repos.businessReports.listTrackerInvoices(businessId, year)).sort(
    (a, b) =>
      (a.issue_date ?? "").localeCompare(b.issue_date ?? "") ||
      naturalCompare(a.number, b.number) ||
      a.id - b.id,
  );

  const settledDate = (inv: (typeof invoices)[number]): string | null =>
    inv.paid_cents + inv.credited_cents >= inv.total_cents ? inv.last_paid_date : null;
  const lastIndexOfDate = new Map<string, number>();
  const groupNet = new Map<string, number>();
  invoices.forEach((inv, index) => {
    const date = settledDate(inv);
    if (date === null) return;
    lastIndexOfDate.set(date, index);
    groupNet.set(date, (groupNet.get(date) ?? 0) + inv.total_cents - inv.credited_cents);
  });

  const rows: TrackerExportRow[] = invoices.map((inv, index) => {
    const paidDate = settledDate(inv);
    const isLast = paidDate !== null && lastIndexOfDate.get(paidDate) === index;
    return {
      invoice_date: inv.issue_date,
      amount_cents: inv.total_cents,
      number: inv.number,
      paid_date: paidDate,
      deposit_cents: isLast ? (groupNet.get(paidDate) ?? 0) : null,
    };
  });
  return {
    business_id: businessId,
    year,
    rows,
    total_invoiced_cents: sum(rows.map((r) => r.amount_cents)),
    total_deposited_cents: sum(rows.map((r) => r.deposit_cents ?? 0)),
    unpaid_cents: sum(
      invoices.map((inv) => Math.max(0, inv.total_cents - inv.paid_cents - inv.credited_cents)),
    ),
  };
}

// ---------------------------------------------------------------- tables and CSV

const text = (value: string): BusinessReportCell => ({ kind: "text", value });
const cents = (amountCents: number): BusinessReportCell => ({ kind: "cents", amountCents });
const optCents = (amountCents: number | null): BusinessReportCell =>
  amountCents === null ? text("") : cents(amountCents);
const optDate = (iso: string | null): BusinessReportCell =>
  iso === null ? text("") : { kind: "date", iso };

export function revenueReportTable(report: RevenueReport): BusinessReportTable {
  const first = report.group_by === "month" ? "Month" : "Customer";
  return {
    sheetName: "Revenue",
    headers: [first, "Invoiced", "Credited", "Net invoiced", "Collected"],
    rows: [
      ...report.rows.map((row) => ({
        cells: [
          text(row.label),
          cents(row.invoiced_cents),
          cents(row.credited_cents),
          cents(row.net_invoiced_cents),
          cents(row.collected_cents),
        ],
      })),
      {
        cells: [
          text("Total"),
          cents(report.totals.invoiced_cents),
          cents(report.totals.credited_cents),
          cents(report.totals.net_invoiced_cents),
          cents(report.totals.collected_cents),
        ],
      },
    ],
  };
}

export function reconcile1099Table(report: Reconcile1099Report): BusinessReportTable {
  return {
    sheetName: "1099 reconciliation",
    headers: ["Customer", "Reported", "Collected", "Difference"],
    rows: [
      ...report.rows.map((row) => ({
        cells: [
          text(row.customer_name),
          optCents(row.reported_cents),
          cents(row.collected_cents),
          optCents(row.difference_cents),
        ],
      })),
      {
        cells: [
          text("Total"),
          cents(report.totals.reported_cents),
          cents(report.totals.collected_cents),
          cents(report.totals.difference_cents),
        ],
      },
    ],
  };
}

export function incomeSummaryTable(summary: YearEndIncomeSummary): BusinessReportTable {
  return {
    sheetName: "Year-end income",
    headers: ["Customer", "Payments", "Collected"],
    rows: [
      ...summary.rows.map((row) => ({
        cells: [
          text(row.customer_name),
          { kind: "integer", value: row.payment_count } as BusinessReportCell,
          cents(row.collected_cents),
        ],
      })),
      {
        cells: [
          text("Total"),
          { kind: "integer", value: sum(summary.rows.map((r) => r.payment_count)) },
          cents(summary.total_cents),
        ],
      },
    ],
  };
}

export function trackerExportTable(layout: TrackerExport): BusinessReportTable {
  const blank = (): BusinessReportCell[] => [text(""), text(""), text(""), text(""), text("")];
  return {
    sheetName: "Tracker",
    headers: ["Invoice date", "Amount", "Invoice #", "Paid date", "Deposit"],
    rows: [
      ...layout.rows.map((row) => ({
        cells: [
          optDate(row.invoice_date),
          cents(row.amount_cents),
          text(row.number ?? ""),
          optDate(row.paid_date),
          optCents(row.deposit_cents),
        ],
      })),
      { cells: blank() },
      {
        cells: [
          text("Year total"),
          cents(layout.total_invoiced_cents),
          text(""),
          text(""),
          cents(layout.total_deposited_cents),
        ],
      },
      {
        cells: [text("Unpaid total"), cents(layout.unpaid_cents), text(""), text(""), text("")],
      },
    ],
  };
}

function csvField(cell: BusinessReportCell): string {
  switch (cell.kind) {
    case "cents":
      return formatCentsDecimal(cell.amountCents);
    case "date":
      return cell.iso;
    case "integer":
      return String(cell.value);
    case "text":
      return /^[=+\-@\t\r]/.test(cell.value) ? `'${cell.value}` : cell.value;
  }
}

function escapeCsv(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** RFC 4180 CSV (CRLF, no BOM; the export command adds it). Text cells are formula-guarded. */
export function reportTableToCsv(table: BusinessReportTable): string {
  const lines = [
    table.headers.map(escapeCsv).join(","),
    ...table.rows.map((row) => row.cells.map((cell) => escapeCsv(csvField(cell))).join(",")),
  ];
  return `${lines.join("\r\n")}\r\n`;
}
