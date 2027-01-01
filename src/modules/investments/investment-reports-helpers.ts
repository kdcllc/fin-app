/** Pure helpers for the Investment reports page: labels, flag text, rate text and CSV builders. */
import {
  formatCentsDecimal,
  reportCsv,
  type AllocationReport,
  type NetWorthReport,
  type PerformancePeriod,
  type PerformanceReport,
  type ReportFlag,
} from "../../core";

export const NET_WORTH_MONTHS = [12, 24, 60] as const;

export const PERIOD_LABELS: Record<PerformancePeriod, string> = {
  ytd: "Year to date",
  "1y": "Last 12 months",
  "3y": "Last 3 years",
  all: "Since the first deposit",
};

export const SLICE_LABELS: Record<string, string> = {
  stock: "Stocks",
  fund: "Funds",
  metal: "Metals",
  cash: "Cash",
  other: "Other",
  taxable: "Taxable",
  tax_deferred: "Tax-deferred",
  tax_free: "Tax-free",
  tax_exempt: "Tax-free",
};

export function sliceLabel(key: string): string {
  return SLICE_LABELS[key] ?? key.replace(/_/g, " ");
}

/** Basis points as a percent with two decimals: 2550 -> "25.50%". */
export function formatBp(bp: number): string {
  const sign = bp < 0 ? "-" : "";
  const abs = Math.abs(bp);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}%`;
}

/** Said after a rate when the flows change direction more than once, so other rates may also fit. */
export const MULTIPLE_RATES_NOTE = "Other rates may also fit these cash flows";

/**
 * An annualized rate (a fraction) to two decimals, or the reason it is missing. A `note` of
 * "multiple_rates_possible" adds a warning after the rate.
 */
export function rateText(xirr: number | null, reason?: string, note?: string): string {
  const warning = note === "multiple_rates_possible" ? ` (${MULTIPLE_RATES_NOTE})` : "";
  if (xirr !== null) return `${(xirr * 100).toFixed(2)}%${warning}`;
  switch (reason) {
    case "under 30 days":
      return "Under 30 days from the first flow: no rate";
    case "no activity":
      return "No activity in this period";
    case "no_sign_change":
      return "No rate: the money only went one way";
    case "did_not_converge":
      return `No rate: the calculation did not settle on an answer${warning}`;
    default:
      return reason ?? "No rate";
  }
}

export function flagText(flag: ReportFlag): string {
  return flag.flag === "stale_price" && flag.priceDate !== null
    ? `${flag.accountName}: price from ${flag.priceDate}`
    : `${flag.accountName}: no price, at cost`;
}

export function netWorthCsv(report: NetWorthReport): string {
  return reportCsv(report.points, [
    { header: "Date", value: (p) => p.date },
    { header: "Assets", value: (p) => formatCentsDecimal(p.assets_cents) },
    { header: "Liabilities", value: (p) => formatCentsDecimal(p.liabilities_cents) },
    { header: "Net worth", value: (p) => formatCentsDecimal(p.net_cents) },
    { header: "Holdings without a current price", value: (p) => p.flagged },
  ]);
}

export function allocationCsv(report: AllocationReport): string {
  const rows = [
    ...report.byAssetType.map((s) => ({ group: "Asset type", s })),
    ...report.byTaxTreatment.map((s) => ({ group: "Tax treatment", s })),
  ];
  return reportCsv(rows, [
    { header: "Group", value: (r) => r.group },
    { header: "Slice", value: (r) => sliceLabel(r.s.key) },
    { header: "Value", value: (r) => formatCentsDecimal(r.s.value_cents) },
    { header: "Percent", value: (r) => formatBp(r.s.percent_bp) },
  ]);
}

export function performanceCsv(
  report: PerformanceReport,
  names: ReadonlyMap<number, string>,
): string {
  return reportCsv(report.rows, [
    {
      header: "Account",
      value: (r) =>
        r.scope === "all" ? "All brokerages" : (names.get(r.scope) ?? String(r.scope)),
    },
    { header: "Period", value: (r) => PERIOD_LABELS[r.period] },
    { header: "Start value", value: (r) => formatCentsDecimal(r.start_value_cents) },
    { header: "End value", value: (r) => formatCentsDecimal(r.end_value_cents) },
    { header: "Net flows", value: (r) => formatCentsDecimal(r.net_flows_cents) },
    { header: "Annualized return", value: (r) => rateText(r.xirr, r.reason, r.note) },
  ]);
}
