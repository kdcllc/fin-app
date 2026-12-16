import type { Database, SqlValue } from "./db";
import type { Payment } from "./entities";
import { ValidationError } from "./errors";
import type { BillPayGrid } from "./payment-grid";
import { getReportDatabase } from "./report-db-link";
import type { Repositories } from "./index";

const UTF8_BOM = "\uFEFF";
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_HEADERS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

export type ReportDimension = "category" | "payee" | "account" | "total";
export type ReportGrain = "all" | "month" | "year";

export interface ReportFilter {
  from: string;
  to: string;
  accountId?: number;
  categoryId?: number | null;
  /**
   * Restrict to these funding-account ids. Default: undefined (no restriction);
   * `[]` matches no payments.
   */
  accountIds?: number[];
  /**
   * Restrict to these category (EXPENSE account) ids. Default: undefined (no
   * restriction); `[]` matches no payments unless `includeUncategorized` is true.
   */
  categoryIds?: number[];
  /**
   * Also match Uncategorized payments. Default: false. Only has an effect when
   * `categoryIds` is defined.
   */
  includeUncategorized?: boolean;
}

export interface ReportQuerySpec {
  dimension: ReportDimension;
  grain: ReportGrain;
  filter: ReportFilter;
}

export interface ReportRow {
  groupKey: number | null;
  groupLabel: string;
  periodKey: string;
  total_cents: number;
  count: number;
}

export interface ReportPaymentRow extends Payment {
  payee_name: string;
  account_name: string;
  category_name: string;
}

interface AggregateRow {
  group_key: number | null;
  group_label: string | null;
  period_key: string | null;
  total_cents: number;
  count: number;
}

/**
 * Payment-shaped transactions (non-NULL payee, exactly two splits: one EXPENSE,
 * one ASSET/LIABILITY) projected as legacy payment rows. `category_id` is NULL
 * for the `uncategorized` system account.
 */
const PAYMENT_SHAPED = `(
  SELECT t.id AS id,
         t.payee_id AS payee_id,
         fs.account_id AS account_id,
         CASE WHEN ea.system_role = 'uncategorized' THEN NULL ELSE es.account_id END AS category_id,
         CASE WHEN ea.system_role = 'uncategorized' THEN NULL ELSE ea.name END AS category_name,
         t.date AS date,
         es.amount_cents AS amount_cents,
         t.memo AS memo,
         t.check_number AS check_number,
         t.source AS source,
         t.external_ref AS external_ref,
         t.source_sheet AS source_sheet,
         t.source_row AS source_row,
         t.source_col AS source_col,
         t.occurrence_index AS occurrence_index,
         t.created_at AS created_at
  FROM transactions t
  JOIN splits es ON es.transaction_id = t.id
  JOIN accounts ea ON ea.id = es.account_id AND ea.type = 'EXPENSE'
  JOIN splits fs ON fs.transaction_id = t.id AND fs.id != es.id
  JOIN accounts fa ON fa.id = fs.account_id AND fa.type IN ('ASSET', 'LIABILITY')
  WHERE t.payee_id IS NOT NULL
    AND (SELECT COUNT(*) FROM splits c WHERE c.transaction_id = t.id) = 2
)`;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseIsoDate(value: string): { year: number; month: number; day: number } | null {
  const match = ISO_DATE_PATTERN.exec(value);
  if (!match) return null;

  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1) return null;
  if (day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

function formatLocalIsoDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function validateReportFilter(filter: ReportFilter): void {
  const from = parseIsoDate(filter.from);
  const to = parseIsoDate(filter.to);
  if (!from || !to) {
    throw new ValidationError("Invalid date range.");
  }
  if (filter.from > filter.to) {
    throw new ValidationError("Start date must be on or before end date.");
  }
  for (const [name, ids] of [
    ["accountIds", filter.accountIds],
    ["categoryIds", filter.categoryIds],
  ] as const) {
    if (ids === undefined) continue;
    if (!Array.isArray(ids) || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
      throw new ValidationError(`${name} must be an array of positive integers.`);
    }
  }
}

function buildFilterClauses(filter: ReportFilter): { clauses: string[]; params: SqlValue[] } {
  validateReportFilter(filter);
  const clauses = ["p.date >= ?", "p.date <= ?"];
  const params: SqlValue[] = [filter.from, filter.to];

  if (filter.accountId !== undefined) {
    clauses.push("p.account_id = ?");
    params.push(filter.accountId);
  }
  if (filter.categoryId === null) {
    clauses.push("p.category_id IS NULL");
  } else if (filter.categoryId !== undefined) {
    clauses.push("p.category_id = ?");
    params.push(filter.categoryId);
  }
  if (filter.accountIds !== undefined) {
    if (filter.accountIds.length === 0) {
      clauses.push("0 = 1");
    } else {
      clauses.push(`p.account_id IN (${filter.accountIds.map(() => "?").join(", ")})`);
      params.push(...filter.accountIds);
    }
  }
  if (filter.categoryIds !== undefined) {
    const includeNull = filter.includeUncategorized === true;
    if (filter.categoryIds.length === 0) {
      clauses.push(includeNull ? "p.category_id IS NULL" : "0 = 1");
    } else {
      const inList = `p.category_id IN (${filter.categoryIds.map(() => "?").join(", ")})`;
      clauses.push(includeNull ? `(${inList} OR p.category_id IS NULL)` : inList);
      params.push(...filter.categoryIds);
    }
  }

  return { clauses, params };
}

function sortAllGrainRows(rows: ReportRow[]): ReportRow[] {
  return [...rows].sort((left, right) => {
    if (right.total_cents !== left.total_cents) return right.total_cents - left.total_cents;
    const labelOrder = left.groupLabel.localeCompare(right.groupLabel);
    if (labelOrder !== 0) return labelOrder;
    if (left.groupKey === null && right.groupKey === null) return 0;
    if (left.groupKey === null) return 1;
    if (right.groupKey === null) return -1;
    return left.groupKey - right.groupKey;
  });
}

function enumerateMonths(from: string, to: string): string[] {
  let year = Number.parseInt(from.slice(0, 4), 10);
  let month = Number.parseInt(from.slice(5, 7), 10);
  const endYear = Number.parseInt(to.slice(0, 4), 10);
  const endMonth = Number.parseInt(to.slice(5, 7), 10);
  const months: string[] = [];

  while (year < endYear || (year === endYear && month <= endMonth)) {
    months.push(`${year}-${pad2(month)}`);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }

  return months;
}

export function calendarYearWindow(year: number): { from: string; to: string } {
  const padded = year.toString().padStart(4, "0");
  return { from: `${padded}-01-01`, to: `${padded}-12-31` };
}

export function trailing12Window(asOf: Date): { from: string; to: string } {
  const to = formatLocalIsoDate(asOf);
  const priorYear = asOf.getFullYear() - 1;
  const monthIndex = asOf.getMonth();
  const day = asOf.getDate();
  const lastDay = new Date(priorYear, monthIndex + 1, 0).getDate();
  const clampedDay = Math.min(day, lastDay);
  const fromDate = new Date(priorYear, monthIndex, clampedDay);
  return { from: formatLocalIsoDate(fromDate), to };
}

export function yoyWindowForCalendarYear(year: number): { from: string; to: string } {
  const padded = year.toString().padStart(4, "0");
  const prior = (year - 1).toString().padStart(4, "0");
  return { from: `${prior}-01-01`, to: `${padded}-12-31` };
}

export async function allTimeWindow(
  repos: Repositories,
): Promise<{ from: string; to: string } | null> {
  const [row] = await getReportDatabase(repos).select<{
    min_date: string | null;
    max_date: string | null;
  }>(`SELECT MIN(date) AS min_date, MAX(date) AS max_date FROM ${PAYMENT_SHAPED}`);
  if (!row?.min_date || !row.max_date) return null;
  return { from: row.min_date, to: row.max_date };
}

export function formatCentsDecimal(amountCents: number): string {
  const sign = amountCents < 0 ? "-" : "";
  const abs = Math.abs(amountCents);
  const dollars = Math.floor(abs / 100);
  const cents = (abs % 100).toString().padStart(2, "0");
  return `${sign}${dollars}.${cents}`;
}

function escapeCsvField(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function csvLine(fields: string[]): string {
  return fields.map(escapeCsvField).join(",");
}

export function formatReportCsv(rows: ReportRow[]): string {
  const usePeriod = rows.some((row) => row.periodKey.length > 0);
  const headers = usePeriod ? ["Period", "Total", "Count"] : ["Group", "Total", "Count"];
  const lines = [csvLine(headers)];

  for (const row of rows) {
    if (usePeriod) {
      lines.push(csvLine([row.periodKey, formatCentsDecimal(row.total_cents), String(row.count)]));
    } else {
      lines.push(csvLine([row.groupLabel, formatCentsDecimal(row.total_cents), String(row.count)]));
    }
  }

  return `${UTF8_BOM}${lines.join("\r\n")}\r\n`;
}

export function formatPaymentsCsv(payments: ReportPaymentRow[]): string {
  const headers = ["Date", "Payee", "Account", "Category", "Amount", "Memo", "Check #"];
  const lines = [csvLine(headers)];

  for (const payment of payments) {
    lines.push(
      csvLine([
        payment.date,
        payment.payee_name,
        payment.account_name,
        payment.category_name,
        formatCentsDecimal(payment.amount_cents),
        payment.memo ?? "",
        payment.check_number ?? "",
      ]),
    );
  }

  return `${UTF8_BOM}${lines.join("\r\n")}\r\n`;
}

export function formatYearSheetCsv(grid: BillPayGrid): string {
  const headers = ["Payee", ...MONTH_HEADERS, "Total"];
  const lines = [csvLine(headers)];

  for (const row of grid.rows) {
    lines.push(
      csvLine([
        row.payee_name,
        ...row.cells.map((cell) => formatCentsDecimal(cell.total_cents)),
        formatCentsDecimal(row.row_total_cents),
      ]),
    );
  }

  lines.push(
    csvLine([
      "Month Total",
      ...grid.month_totals.map((month) => formatCentsDecimal(month.total_cents)),
      formatCentsDecimal(grid.grand_total_cents),
    ]),
  );

  return `${UTF8_BOM}${lines.join("\r\n")}\r\n`;
}

const PAYMENT_COLUMNS =
  "p.id, p.payee_id, p.account_id, p.category_id, p.date, p.amount_cents, p.memo, p.check_number, p.source, p.external_ref, p.source_sheet, p.source_row, p.source_col, p.occurrence_index, p.created_at";

export async function listPaymentsForReport(
  repos: Repositories,
  filter: ReportFilter,
): Promise<ReportPaymentRow[]> {
  const { clauses, params } = buildFilterClauses(filter);
  return getReportDatabase(repos).select<ReportPaymentRow>(
    `SELECT ${PAYMENT_COLUMNS},
            py.name AS payee_name,
            a.name AS account_name,
            COALESCE(p.category_name, 'Uncategorized') AS category_name
     FROM ${PAYMENT_SHAPED} p
     JOIN payees py ON py.id = p.payee_id
     JOIN accounts a ON a.id = p.account_id
     WHERE ${clauses.join(" AND ")}
     ORDER BY p.date, p.id`,
    params,
  );
}

async function aggregateCategoryAll(db: Database, filter: ReportFilter): Promise<ReportRow[]> {
  const { clauses, params } = buildFilterClauses(filter);
  const rows = await db.select<AggregateRow>(
    `SELECT p.category_id AS group_key,
            COALESCE(p.category_name, 'Uncategorized') AS group_label,
            SUM(p.amount_cents) AS total_cents,
            COUNT(*) AS count
     FROM ${PAYMENT_SHAPED} p
     WHERE ${clauses.join(" AND ")}
     GROUP BY p.category_id`,
    params,
  );

  return sortAllGrainRows(
    rows.map((row) => ({
      groupKey: row.group_key,
      groupLabel: row.group_label ?? "Uncategorized",
      periodKey: "",
      total_cents: row.total_cents,
      count: row.count,
    })),
  );
}

async function aggregatePayeeAll(db: Database, filter: ReportFilter): Promise<ReportRow[]> {
  const { clauses, params } = buildFilterClauses(filter);
  const rows = await db.select<AggregateRow>(
    `SELECT p.payee_id AS group_key,
            py.name AS group_label,
            SUM(p.amount_cents) AS total_cents,
            COUNT(*) AS count
     FROM ${PAYMENT_SHAPED} p
     JOIN payees py ON py.id = p.payee_id
     WHERE ${clauses.join(" AND ")}
     GROUP BY p.payee_id`,
    params,
  );

  return sortAllGrainRows(
    rows.map((row) => ({
      groupKey: row.group_key,
      groupLabel: row.group_label ?? "",
      periodKey: "",
      total_cents: row.total_cents,
      count: row.count,
    })),
  );
}

async function aggregateAccountAll(db: Database, filter: ReportFilter): Promise<ReportRow[]> {
  const { clauses, params } = buildFilterClauses(filter);
  const rows = await db.select<AggregateRow>(
    `SELECT p.account_id AS group_key,
            a.name AS group_label,
            SUM(p.amount_cents) AS total_cents,
            COUNT(*) AS count
     FROM ${PAYMENT_SHAPED} p
     JOIN accounts a ON a.id = p.account_id
     WHERE ${clauses.join(" AND ")}
     GROUP BY p.account_id`,
    params,
  );

  return sortAllGrainRows(
    rows.map((row) => ({
      groupKey: row.group_key,
      groupLabel: row.group_label ?? "",
      periodKey: "",
      total_cents: row.total_cents,
      count: row.count,
    })),
  );
}

async function aggregateTotalMonth(db: Database, filter: ReportFilter): Promise<ReportRow[]> {
  const { clauses, params } = buildFilterClauses(filter);
  const rows = await db.select<AggregateRow>(
    `SELECT substr(p.date, 1, 7) AS period_key,
            SUM(p.amount_cents) AS total_cents,
            COUNT(*) AS count
     FROM ${PAYMENT_SHAPED} p
     WHERE ${clauses.join(" AND ")}
     GROUP BY substr(p.date, 1, 7)
     ORDER BY period_key`,
    params,
  );

  const byPeriod = new Map(rows.map((row) => [row.period_key ?? "", row] as const));
  return enumerateMonths(filter.from, filter.to).map((periodKey) => {
    const match = byPeriod.get(periodKey);
    return {
      groupKey: null,
      groupLabel: "",
      periodKey,
      total_cents: match?.total_cents ?? 0,
      count: match?.count ?? 0,
    };
  });
}

async function aggregateTotalYear(db: Database, filter: ReportFilter): Promise<ReportRow[]> {
  const { clauses, params } = buildFilterClauses(filter);
  const rows = await db.select<AggregateRow>(
    `SELECT substr(p.date, 1, 4) AS period_key,
            SUM(p.amount_cents) AS total_cents,
            COUNT(*) AS count
     FROM ${PAYMENT_SHAPED} p
     WHERE ${clauses.join(" AND ")}
     GROUP BY substr(p.date, 1, 4)
     ORDER BY period_key`,
    params,
  );

  return rows.map((row) => ({
    groupKey: null,
    groupLabel: "",
    periodKey: row.period_key ?? "",
    total_cents: row.total_cents,
    count: row.count,
  }));
}

export async function runReportQuery(
  repos: Repositories,
  spec: ReportQuerySpec,
): Promise<ReportRow[]> {
  validateReportFilter(spec.filter);
  const db = getReportDatabase(repos);

  if (spec.dimension === "category" && spec.grain === "all") {
    return aggregateCategoryAll(db, spec.filter);
  }
  if (spec.dimension === "payee" && spec.grain === "all") {
    return aggregatePayeeAll(db, spec.filter);
  }
  if (spec.dimension === "account" && spec.grain === "all") {
    return aggregateAccountAll(db, spec.filter);
  }
  if (spec.dimension === "total" && spec.grain === "month") {
    return aggregateTotalMonth(db, spec.filter);
  }
  if (spec.dimension === "total" && spec.grain === "year") {
    return aggregateTotalYear(db, spec.filter);
  }

  throw new ValidationError("Unsupported report query.");
}
