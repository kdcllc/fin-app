/**
 * The investment reports contract (capital gains, net worth, allocation, performance).
 * Money is integer cents; percentages are basis points; reports never call each other.
 */
import type { Commodity, InvestmentTaxTreatment } from "../investment-types";
import { escapeCsvField, UTF8_BOM } from "../../csv-text";
import type { HoldingPosition } from "../investments";

/** How a holding's value was found: priced on the date, an older price, or no price (at cost). */
export type ValuationFlag = "priced" | "stale_price" | "no_price_at_cost";

export type AssetType = "stock" | "fund" | "metal" | "cash" | "other";

/** A holding with its value on a date; a Cash row has `commodity: null`. */
export interface ValuedHolding extends Omit<HoldingPosition, "commodity"> {
  commodity: Commodity | null;
  /** Integer cents. */
  valueCents: number;
  flag: ValuationFlag;
  /** Date of the price used; null when there is none (or for Cash). */
  priceDate: string | null;
  assetType: AssetType;
  /** From `investment_accounts.tax_treatment` of the brokerage. */
  taxTreatment: InvestmentTaxTreatment;
}

/** A holding on a date that was not valued at a same-day price. */
export interface ReportFlag {
  accountId: number;
  accountName: string;
  date: string;
  flag: "stale_price" | "no_price_at_cost";
  priceDate: string | null;
}

export interface CapitalGainRow {
  acquired: string;
  sold: string;
  description: string;
  /** Scaled units. */
  quantity: number;
  proceeds_cents: number;
  cost_cents: number;
  gain_cents: number;
  term: "short" | "long";
  /** True for a sale inside a retirement account (tax-sheltered). */
  retirement: boolean;
}

export interface CapitalGainsReport {
  taxYear: number;
  rows: CapitalGainRow[];
  totals: { short_cents: number; long_cents: number; retirement_cents: number };
  /** Always empty for capital gains. */
  flags: ReportFlag[];
}

export interface NetWorthPoint {
  date: string;
  assets_cents: number;
  liabilities_cents: number;
  net_cents: number;
  /** Count of holdings valued without a same-day price at that date. */
  flagged: number;
}

export interface NetWorthReport {
  points: NetWorthPoint[];
  flags: ReportFlag[];
}

export interface Slice {
  key: string;
  value_cents: number;
  /** Basis points; the slices sum to 10000 (largest remainder). */
  percent_bp: number;
}

export interface AllocationReport {
  date: string;
  total_cents: number;
  byAssetType: Slice[];
  byTaxTreatment: Slice[];
  flags: ReportFlag[];
}

export type PerformancePeriod = "ytd" | "1y" | "3y" | "all";

export interface PerformanceRow {
  /** A brokerage account id, or "all". */
  scope: number | "all";
  period: PerformancePeriod;
  start_value_cents: number;
  end_value_cents: number;
  net_flows_cents: number;
  /** Annualized money-weighted return as a fraction, or null when it cannot be computed. */
  xirr: number | null;
  /** Why `xirr` is null: "no activity", "under 30 days", "no sign change" or "did_not_converge". */
  reason?: string;
  /** "multiple_rates_possible" when the flows change sign more than once (the rate may not be unique). */
  note?: string;
}

export interface PerformanceReport {
  rows: PerformanceRow[];
  flags: ReportFlag[];
}

export interface CsvColumn<T> {
  header: string;
  value: (row: T) => string | number;
}

/** CSV text (BOM, CRLF lines): quote fields with a comma, quote or newline; double quotes. */
export function reportCsv<T>(rows: readonly T[], columns: readonly CsvColumn<T>[]): string {
  const lines = [columns.map((c) => escapeCsvField(c.header)).join(",")];
  for (const row of rows) {
    lines.push(columns.map((c) => escapeCsvField(String(c.value(row)))).join(","));
  }
  return `${UTF8_BOM}${lines.join("\r\n")}\r\n`;
}
