/**
 * Yearly business income and expenses grouped by line of the IRS form that fits the business's
 * tax treatment, a worksheet to help fill in that form (not a tax return and not tax advice).
 * Money is integer cents; no SQL here.
 */
import type { BusinessReportTable } from "./business-reports";
import { businessProfitLoss } from "./business-finance";
import type { AccountingBasis } from "./business-finance-types";
import {
  crosswalkTaxLineCode,
  findTaxLineDef,
  lineYear,
  taxFormLabel,
  taxLineDefs,
  type BusinessTaxLineDef,
  type BusinessTaxLineKind,
} from "./business-tax-lines";
import type { TaxTreatment } from "./business-types";
import { getBusiness } from "./businesses";
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import { resolveEffectiveTaxLines } from "../repositories/tax-lines";
import { joinTxfLines, txfHeaderLines, txfSummaryRecord } from "../txf";

export interface BusinessTaxLineTotal {
  line_key: string;
  line: string;
  label: string;
  kind: "income" | "cogs" | "expense";
  total_cents: number;
  transaction_count: number;
  items: { label: string; account_id: number | null; total_cents: number }[];
}

export interface BusinessTaxReport {
  business_id: number;
  year: number;
  basis: AccountingBasis;
  treatment: TaxTreatment;
  form_label: string;
  lines: BusinessTaxLineTotal[];
  unassigned: {
    label: string;
    account_id: number | null;
    kind: "income" | "expense";
    total_cents: number;
    assignable: boolean;
  }[];
  income_cents: number;
  expense_cents: number;
  net_cents: number;
  line_year_exact: boolean;
  notes: string[];
}

type Direction = "income" | "expense";

const directionOk = (def: BusinessTaxLineDef, direction: Direction): boolean =>
  direction === "income" ? def.kind === "income" : def.kind !== "income";

export function businessTaxLineOptions(
  treatment: TaxTreatment,
  year: number,
): { key: string; line: string; label: string; kind: BusinessTaxLineKind }[] {
  const out: { key: string; line: string; label: string; kind: BusinessTaxLineKind }[] = [];
  for (const def of taxLineDefs(treatment)) {
    const line = def.lineNumber(year);
    if (line !== null) out.push({ key: def.key, line, label: def.label, kind: def.kind });
  }
  return out;
}

export async function setBusinessTaxLine(
  repos: Repositories,
  businessId: number,
  accountId: number,
  lineKey: string | null,
): Promise<void> {
  const business = await getBusiness(repos, businessId);
  if (!business) throw new ValidationError(`business ${businessId} does not exist`);
  if (!(await repos.ledger.getAccount(accountId))) {
    throw new ValidationError(`account ${accountId} does not exist`);
  }
  if (lineKey !== null) {
    if (!business.tax_treatment) throw new ValidationError("the business has no tax treatment set");
    if (!findTaxLineDef(business.tax_treatment, lineKey)) {
      throw new ValidationError(
        `line ${lineKey} is not on ${taxFormLabel(business.tax_treatment)}`,
      );
    }
  }
  await repos.businessFinance.setTaxLineMapping(businessId, accountId, lineKey);
}

/**
 * The one tax line rule of the business tax report, built once for a business: an account's own
 * `business_tax_lines` row of the right direction or the nearest such row above it, else the
 * Schedule C `account_tax_lines` crosswalk onto this business's form, else `defaultDef` when the
 * account has no `account_tax_lines` line at all.
 */
export function createTaxLineLookup(data: {
  treatment: TaxTreatment;
  accounts: readonly { id: number; parent_id: number | null }[];
  ownRows: readonly { account_id: number; line_key: string }[];
  taxLines: readonly { id: number; code: string }[];
  mappings: readonly { accountId: number; taxLineId: number }[];
}): (
  accountId: number,
  direction: Direction,
  defaultDef?: BusinessTaxLineDef | null,
) => BusinessTaxLineDef | null {
  const { treatment } = data;
  const parentOf = new Map(data.accounts.map((a) => [a.id, a.parent_id]));
  const own = new Map(data.ownRows.map((r) => [r.account_id, r.line_key]));
  const effective = resolveEffectiveTaxLines(
    data.accounts.map((a) => ({ id: a.id, parentId: a.parent_id })),
    [...data.mappings],
  );
  const codeById = new Map(data.taxLines.map((l) => [l.id, l.code]));

  const ownLine = (accountId: number, direction: Direction): BusinessTaxLineDef | null => {
    const seen = new Set<number>();
    let current: number | null = accountId;
    while (current !== null && !seen.has(current)) {
      seen.add(current);
      const key = own.get(current);
      const def = key === undefined ? null : findTaxLineDef(treatment, key);
      if (def && directionOk(def, direction)) return def;
      current = parentOf.get(current) ?? null;
    }
    return null;
  };

  return (accountId, direction, defaultDef = null) => {
    let def = ownLine(accountId, direction);
    if (!def) {
      const lineId = effective.get(accountId) ?? null;
      const code = lineId === null ? undefined : codeById.get(lineId);
      if (code?.startsWith("SCH_C_")) {
        const crossed = crosswalkTaxLineCode(treatment, code);
        if (crossed && directionOk(crossed, direction)) def = crossed;
      } else if (lineId === null) {
        def = defaultDef;
      }
    }
    return def;
  };
}

/**
 * The expense line of every account for one business: the same rule the report uses, so a
 * screen shows the line the report will use. `null` for a business with no tax treatment.
 */
export async function loadExpenseTaxLineLookup(
  repos: Repositories,
  businessId: number,
): Promise<{
  treatment: TaxTreatment;
  line: (accountId: number) => BusinessTaxLineDef | null;
} | null> {
  const business = await getBusiness(repos, businessId);
  if (!business) throw new ValidationError(`business ${businessId} does not exist`);
  const treatment = business.tax_treatment;
  if (!treatment) return null;
  const [accounts, ownRows, taxLines, mappings] = await Promise.all([
    repos.ledger.listAccounts(),
    repos.businessFinance.listTaxLineMappings(businessId),
    repos.taxLines.list({ includeArchived: true }),
    repos.taxLines.listMappings(),
  ]);
  const lookup = createTaxLineLookup({ treatment, accounts, ownRows, taxLines, mappings });
  return { treatment, line: (accountId) => lookup(accountId, "expense") };
}

interface Bucket {
  def: BusinessTaxLineDef;
  raw_cents: number; // credit-positive for income, debit-positive for expenses
  txns: Set<number>;
  items: { label: string; account_id: number | null; raw_cents: number }[];
}

export async function businessTaxReport(
  repos: Repositories,
  businessId: number,
  opts: { year: number; basis: AccountingBasis },
): Promise<BusinessTaxReport> {
  const business = await getBusiness(repos, businessId);
  if (!business) throw new ValidationError(`business ${businessId} does not exist`);
  const treatment = business.tax_treatment;
  if (!treatment) throw new ValidationError("set the business's tax treatment first");
  const { year, basis } = opts;
  const pl = await businessProfitLoss(repos, businessId, { year, basis });
  const used = lineYear(year, treatment);

  const [accounts, ownRows, taxLines, mappings, splits] = await Promise.all([
    repos.ledger.listAccounts(),
    repos.businessFinance.listTaxLineMappings(businessId),
    repos.taxLines.list({ includeArchived: true }),
    repos.taxLines.listMappings(),
    repos.businessFinance.listAttributedSplits(businessId, year),
  ]);
  const lookup = createTaxLineLookup({
    treatment,
    accounts,
    ownRows,
    taxLines,
    mappings,
  });

  const grossReceipts = taxLineDefs(treatment).find((d) =>
    d.codes.includes("SCH_C_GROSS_RECEIPTS"),
  );
  const buckets = new Map<string, Bucket>();
  const unassigned: BusinessTaxReport["unassigned"] = [];
  let incomeCents = 0;
  let expenseCents = 0;

  const resolve = (
    accountId: number | null,
    direction: Direction,
    defaultDef: BusinessTaxLineDef | null,
  ): BusinessTaxLineDef | null => {
    const def = accountId === null ? defaultDef : lookup(accountId, direction, defaultDef);
    // A line missing from the form for this year leaves the item unassigned, never dropped.
    return def && def.lineNumber(year) !== null ? def : null;
  };

  const place = (
    def: BusinessTaxLineDef | null,
    direction: Direction,
    label: string,
    accountId: number | null,
    rawCents: number,
    txns: ReadonlySet<number>,
    assignable: boolean,
  ): void => {
    if (direction === "income") incomeCents += rawCents;
    else expenseCents += rawCents;
    if (!def) {
      unassigned.push({
        label,
        account_id: accountId,
        kind: direction,
        total_cents: rawCents,
        assignable,
      });
      return;
    }
    let bucket = buckets.get(def.key);
    if (!bucket) {
      bucket = { def, raw_cents: 0, txns: new Set(), items: [] };
      buckets.set(def.key, bucket);
    }
    bucket.raw_cents += rawCents;
    for (const id of txns) bucket.txns.add(id);
    bucket.items.push({ label, account_id: accountId, raw_cents: rawCents });
  };

  const noTxns: ReadonlySet<number> = new Set();
  const accountTxns = new Map<number, Set<number>>();
  for (const s of splits) {
    // Income credits on an invoice-linked deposit are not on the account's line (see the P&L).
    if (s.account_type === "INCOME" && s.amount_cents < 0 && s.linked_invoice_cents !== 0) continue;
    const set = accountTxns.get(s.account_id) ?? new Set<number>();
    set.add(s.transaction_id);
    accountTxns.set(s.account_id, set);
  }

  for (const l of pl.income) {
    if (l.key === "uncategorized_income") {
      place(null, "income", l.label, null, l.total_cents, noTxns, false);
    } else if (l.key === "invoices" || l.key === "unapplied_deposits") {
      place(
        resolve(null, "income", grossReceipts ?? null),
        "income",
        l.label,
        null,
        l.total_cents,
        noTxns,
        false,
      );
    } else {
      const id = l.account_id;
      const def = resolve(id, "income", grossReceipts ?? null);
      place(
        def,
        "income",
        l.label,
        id,
        l.total_cents,
        id === null ? noTxns : (accountTxns.get(id) ?? noTxns),
        id !== null,
      );
    }
  }
  for (const c of pl.expenses) {
    const def = c.is_uncategorized ? null : resolve(c.account_id, "expense", null);
    place(
      def,
      "expense",
      c.label,
      c.account_id,
      c.total_cents,
      accountTxns.get(c.account_id) ?? noTxns,
      !c.is_uncategorized,
    );
  }

  const lines: BusinessTaxLineTotal[] = [];
  for (const def of taxLineDefs(treatment)) {
    const bucket = buckets.get(def.key);
    const line = def.lineNumber(year);
    if (!bucket || line === null) continue;
    const sign = def.reduces_income ? -1 : 1;
    lines.push({
      line_key: def.key,
      line,
      label: def.label,
      kind: def.kind,
      total_cents: sign * bucket.raw_cents,
      transaction_count: bucket.txns.size,
      items: bucket.items.map((i) => ({
        label: i.label,
        account_id: i.account_id,
        total_cents: sign * i.raw_cents,
      })),
    });
  }

  const notes: string[] = [];
  if (buckets.has(`${treatment}.meals`)) {
    notes.push("Meals are shown at the full amount; the deductible share may be lower.");
  } else {
    // A form without a meals line: name the categories, so the limit can be applied by hand.
    const codeById = new Map(taxLines.map((l) => [l.id, l.code]));
    const codeOf = new Map(mappings.map((m) => [m.accountId, codeById.get(m.taxLineId)]));
    const meals = lines
      .filter(isOtherLine)
      .flatMap((l) =>
        l.items
          .filter(
            (i) =>
              (i.account_id !== null && codeOf.get(i.account_id) === "SCH_C_MEALS") ||
              /\bmeals?\b/i.test(i.label),
          )
          .map((i) => `${i.label} (line ${l.line})`),
      );
    if (meals.length > 0) {
      notes.push(
        `Meals are shown at the full amount; the deductible share may be lower: ${meals.join(", ")}.`,
      );
    }
  }
  if (pl.sales_tax_cents !== 0) notes.push("Sales tax collected is included in income.");
  if (pl.unlinked_payments.count > 0) {
    notes.push(
      `${pl.unlinked_payments.count} invoice ${pl.unlinked_payments.count === 1 ? "payment has" : "payments have"} no linked deposit and may be counted twice.`,
    );
  }
  if (!used.exact) {
    notes.push(
      `Line numbers come from the ${used.year} edition of the form, the nearest confirmed one; check them against the form for ${year}.`,
    );
  }

  return {
    business_id: businessId,
    year,
    basis,
    treatment,
    form_label: taxFormLabel(treatment),
    lines,
    unassigned,
    income_cents: incomeCents,
    expense_cents: expenseCents,
    net_cents: incomeCents - expenseCents,
    line_year_exact: used.exact,
    notes,
  };
}

const text = (value: string) => ({ kind: "text", value }) as const;
const cents = (amountCents: number) => ({ kind: "cents", amountCents }) as const;

/** The catch-all expense line of a form, which the return asks to itemize. */
function isOtherLine(line: BusinessTaxLineTotal): boolean {
  return /\.(other_deductions|other_expenses)$/.test(line.line_key);
}

export interface TaxLineStatement {
  title: string;
  line: string;
  items: { label: string; total_cents: number }[];
  total_cents: number;
}

/** What makes up each "other" expense line; the items add up to the line. */
export function taxLineStatements(report: BusinessTaxReport): TaxLineStatement[] {
  return report.lines
    .filter((l) => isOtherLine(l) && l.items.length > 0)
    .map((l) => ({
      title: `Statement for line ${l.line}, ${l.label}`,
      line: l.line,
      items: l.items.map((i) => ({ label: i.label, total_cents: i.total_cents })),
      total_cents: l.total_cents,
    }));
}

export function businessTaxTable(report: BusinessTaxReport): BusinessReportTable {
  const section = (kind: BusinessTaxLineTotal["kind"]) =>
    kind === "income" ? "Income" : kind === "cogs" ? "Cost of goods sold" : "Expense";
  const rows: BusinessReportTable["rows"] = [];
  for (const l of report.lines) {
    rows.push({
      cells: [text(section(l.kind)), text(l.line), text(l.label), cents(l.total_cents)],
    });
  }
  for (const u of report.unassigned) {
    rows.push({
      cells: [text("Unassigned"), text(""), text(`${u.label} (${u.kind})`), cents(u.total_cents)],
    });
  }
  rows.push({ cells: [text("Total"), text(""), text("Total income"), cents(report.income_cents)] });
  rows.push({
    cells: [text("Total"), text(""), text("Total expenses"), cents(report.expense_cents)],
  });
  rows.push({ cells: [text("Total"), text(""), text("Net"), cents(report.net_cents)] });
  for (const s of taxLineStatements(report)) {
    for (const i of s.items) {
      rows.push({
        cells: [text("Statement"), text(s.line), text(i.label), cents(i.total_cents)],
      });
    }
    rows.push({
      cells: [
        text("Statement"),
        text(s.line),
        text(`Total of line ${s.line}`),
        cents(s.total_cents),
      ],
    });
  }
  for (const note of report.notes)
    rows.push({ cells: [text("Note"), text(""), text(note), text("")] });
  return {
    sheetName: `Tax lines ${report.year}`,
    headers: ["Section", "Line", "Description", "Amount"],
    rows,
  };
}

export async function exportBusinessTxf(
  repos: Repositories,
  report: BusinessTaxReport,
  opts: { generated_on: string },
): Promise<{ text: string; records: number; skipped: { line_key: string; reason: string }[] }> {
  if (report.treatment !== "schedule_c") {
    throw new ValidationError("TXF export is only available for Schedule C");
  }
  const taxLines = await repos.taxLines.list({ includeArchived: true });
  const txfByCode = new Map(taxLines.map((l) => [l.code, l.txfCode]));
  const defs = new Map(taxLineDefs("schedule_c").map((d) => [d.key, d]));
  const out = txfHeaderLines(opts.generated_on);
  const skipped: { line_key: string; reason: string }[] = [];
  let records = 0;
  for (const line of report.lines) {
    const def = defs.get(line.line_key);
    const code = def?.codes[0] ? txfByCode.get(def.codes[0]) : null;
    if (!def || !code) {
      skipped.push({ line_key: line.line_key, reason: "no TXF code" });
      continue;
    }
    if (line.total_cents === 0) continue;
    // Income exports positive, expenses and cost of goods sold negative (see txf.ts).
    out.push(
      ...txfSummaryRecord(code, line.kind === "income" ? line.total_cents : -line.total_cents),
    );
    records += 1;
  }
  return { text: joinTxfLines(out), records, skipped };
}
