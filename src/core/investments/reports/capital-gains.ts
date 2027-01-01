/** Capital gains report: one row per lot assignment sold in a tax year, plus a Form 8949 CSV. */
import type { Repositories } from "../../index";
import { formatCentsDecimal } from "../../report-queries";
import type { GainAssignmentRow } from "../repositories/report-queries";
import { reportCsv, type CapitalGainRow, type CapitalGainsReport, type CsvColumn } from "./types";

/** Units as text from scaled integers (no float math); trailing zeros are dropped. */
function formatQuantity(scaled: number, scale: number): string {
  const whole = Math.trunc(scaled / scale);
  const rem = Math.abs(scaled % scale);
  if (rem === 0) return String(whole);
  const digits = String(scale).length - 1;
  const frac = String(rem).padStart(digits, "0").replace(/0+$/, "");
  return `${scaled < 0 && whole === 0 ? "-" : ""}${whole}.${frac}`;
}

function toRow(r: GainAssignmentRow): CapitalGainRow {
  const label =
    r.commodity_symbol !== null && r.commodity_symbol !== ""
      ? r.commodity_symbol
      : r.commodity_name;
  // Same rule as the postings (investments.ts `sheltered`): the stored tax treatment decides,
  // never the account kind, so a retirement-kind account stored as taxable reports as taxable.
  const retirement = r.tax_treatment !== null && r.tax_treatment !== "taxable";
  return {
    acquired: r.open_date,
    sold: r.sold_date,
    description: `${formatQuantity(r.quantity, r.quantity_scale)} ${label}`,
    quantity: r.quantity,
    proceeds_cents: r.proceeds_cents,
    cost_cents: r.cost_cents,
    gain_cents: r.proceeds_cents - r.cost_cents,
    term: r.term,
    retirement,
  };
}

export async function capitalGains(
  repos: Repositories,
  opts: { taxYear: number },
): Promise<CapitalGainsReport> {
  const year = String(opts.taxYear).padStart(4, "0");
  const assignments = await repos.investmentReports.gainAssignments({
    from: `${year}-01-01`,
    to: `${year}-12-31`,
  });
  const rows = assignments
    .map(toRow)
    .sort((a, b) =>
      a.sold < b.sold
        ? -1
        : a.sold > b.sold
          ? 1
          : a.acquired < b.acquired
            ? -1
            : a.acquired > b.acquired
              ? 1
              : 0,
    );
  const totals = { short_cents: 0, long_cents: 0, retirement_cents: 0 };
  for (const r of rows) {
    if (r.retirement) totals.retirement_cents += r.gain_cents;
    else if (r.term === "short") totals.short_cents += r.gain_cents;
    else totals.long_cents += r.gain_cents;
  }
  return { taxYear: opts.taxYear, rows, totals, flags: [] };
}

interface CsvLine {
  description: string;
  acquired: string;
  sold: string;
  proceeds: number;
  cost: number;
  gain: number;
  term: string;
  section: string;
}

const COLUMNS: CsvColumn<CsvLine>[] = [
  { header: "Description (a)", value: (l) => l.description },
  { header: "Date acquired (b)", value: (l) => l.acquired },
  { header: "Date sold (c)", value: (l) => l.sold },
  { header: "Proceeds (d)", value: (l) => formatCentsDecimal(l.proceeds) },
  { header: "Cost (e)", value: (l) => formatCentsDecimal(l.cost) },
  { header: "Gain or loss (h)", value: (l) => formatCentsDecimal(l.gain) },
  { header: "Term (short or long)", value: (l) => l.term },
  { header: "Section (taxable or retirement)", value: (l) => l.section },
];

/**
 * Form 8949 column order; short-term rows, then long-term, then retirement, with totals rows.
 * Term keeps short or long for every row (retirement rows included); Section marks the
 * retirement rows. The retirement total mixes terms, so its Term is empty.
 */
export function capitalGainsCsv(report: CapitalGainsReport): string {
  const groups: { term: string; section: string; label: string; rows: CapitalGainRow[] }[] = [
    {
      term: "short",
      section: "taxable",
      label: "Total short-term",
      rows: report.rows.filter((r) => !r.retirement && r.term === "short"),
    },
    {
      term: "long",
      section: "taxable",
      label: "Total long-term",
      rows: report.rows.filter((r) => !r.retirement && r.term === "long"),
    },
    {
      term: "",
      section: "retirement",
      label: "Total retirement",
      rows: report.rows.filter((r) => r.retirement),
    },
  ];
  const lines: CsvLine[] = [];
  for (const g of groups) {
    for (const r of g.rows) {
      lines.push({
        description: r.description,
        acquired: r.acquired,
        sold: r.sold,
        proceeds: r.proceeds_cents,
        cost: r.cost_cents,
        gain: r.gain_cents,
        term: r.term,
        section: g.section,
      });
    }
  }
  for (const g of groups) {
    lines.push({
      description: g.label,
      acquired: "",
      sold: "",
      proceeds: g.rows.reduce((s, r) => s + r.proceeds_cents, 0),
      cost: g.rows.reduce((s, r) => s + r.cost_cents, 0),
      gain: g.rows.reduce((s, r) => s + r.gain_cents, 0),
      term: g.term,
      section: g.section,
    });
  }
  return reportCsv(lines, COLUMNS);
}
