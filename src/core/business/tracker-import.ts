/**
 * Invoice-tracker workbook import (backfill): plan from the cells returned by
 * `read_tracker_workbook`, then commit the confirmed plan as issued invoices + payments.
 *
 * Every non-empty cell of a selected sheet lands in exactly one of: an invoice row's fields,
 * the header row, or `unparsed_cells` (CLAUDE.md non-negotiable 5). Sheet names are never
 * used to accept or reject a sheet. No SQL here — only the core invoice/receivable APIs.
 */
import type {
  TrackerCell,
  TrackerColumnMap,
  TrackerCommitResult,
  TrackerDepositGroup,
  TrackerImportOptions,
  TrackerImportPlan,
  TrackerRowPlan,
  TrackerSheet,
  TrackerSheetScore,
  TrackerUnparsedCell,
  TrackerWorkbook,
} from "./business-types";
import { parseMoneyToCents } from "./business-parse";
import { effectiveTermsDays, getBusiness, getCustomer, raiseNextSeq } from "./businesses";
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import { parseNumberSeq } from "./invoice-numbering";
import { findExistingNumbers, insertImportedInvoice } from "./invoices";
import { listDepositCandidates, recordImportedPayment } from "./receivables";

/**
 * The plan also carries the business/customer it was planned for so a commit needs nothing
 * else (the frozen `TrackerImportPlan` type has no such fields; they are plain JSON data and
 * survive cloning).
 */
export type TrackerImportPlanWithOwner = TrackerImportPlan & {
  business_id: number;
  customer_id: number;
};

const DEPOSIT_WINDOW_DAYS = 7;
const MS_PER_DAY = 86_400_000;
const SUMMARY_TEXT_RE = /year|total|unpaid/i;
const SUMMARY_FORMULA_RE = /^\s*=?\s*(SUM|SUBTOTAL)\s*\(/i;

// ---------------------------------------------------------------- cell helpers

function isNonEmpty(cell: TrackerCell): boolean {
  return cell.text.trim() !== "" || cell.formula !== null;
}

function nonEmptyCells(sheet: TrackerSheet): TrackerCell[] {
  return sheet.cells.filter(isNonEmpty);
}

function groupByRow(cells: TrackerCell[]): Map<number, TrackerCell[]> {
  const rows = new Map<number, TrackerCell[]>();
  for (const cell of cells) {
    const list = rows.get(cell.row);
    if (list) list.push(cell);
    else rows.set(cell.row, [cell]);
  }
  for (const list of rows.values()) list.sort((a, b) => a.col - b.col);
  return new Map([...rows.entries()].sort((a, b) => a[0] - b[0]));
}

function isRealDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

function isoFromParts(y: number, m: number, d: number): string | null {
  return isRealDate(y, m, d) ? `${pad(y, 4)}-${pad(m)}-${pad(d)}` : null;
}

/** Excel 1900 date system (serial 61 = 1900-03-01); 46017 -> 2025-12-26. */
function serialToIso(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 2_958_465) return null;
  const date = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * MS_PER_DAY);
  return date.toISOString().slice(0, 10);
}

/** ISO date from a date-column cell, or null when it is not a date. */
export function parseTrackerDateCell(cell: TrackerCell): string | null {
  if (cell.kind === "error" || cell.kind === "bool") return null;
  if (cell.isoDate) return cell.isoDate;
  const text = cell.text.trim();
  if (cell.kind === "number") {
    return /^\d+(\.\d+)?$/.test(text) ? serialToIso(Number(text)) : null;
  }
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|[T\s])/.exec(text);
  if (iso) return isoFromParts(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/.exec(text);
  if (us) {
    const year = us[3].length === 2 ? 2000 + Number(us[3]) : Number(us[3]);
    return isoFromParts(year, Number(us[1]), Number(us[2]));
  }
  return null;
}

function parseAmountCell(cell: TrackerCell): number | null {
  if (cell.kind === "error" || cell.kind === "bool") return null;
  return parseMoneyToCents(cell.text);
}

function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / MS_PER_DAY);
}

// ---------------------------------------------------------------- column detection

type FieldKey = keyof TrackerColumnMap;

const POSITIONAL_MAP: TrackerColumnMap = {
  invoice_date: 0,
  amount: 1,
  number: 2,
  paid_date: 3,
  deposit_amount: 4,
};

/** Which field a header cell names; more specific phrases are tested first. */
function headerField(text: string): FieldKey | null {
  const t = text.trim().toLowerCase();
  if (t === "") return null;
  if (t.includes("paid") || t.includes("received") || t.includes("deposit date")) {
    return "paid_date";
  }
  if (t.includes("deposit") || t.includes("payment amount")) return "deposit_amount";
  if (t.includes("invoice date") || t.includes("date")) return "invoice_date";
  if (t.includes("amount") || t.includes("invoiced")) return "amount";
  if (t.includes("invoice #") || t.includes("number") || t.includes("invoice")) return "number";
  return null;
}

function isYearTitle(cell: TrackerCell): boolean {
  return (
    cell.kind === "number" && cell.formula === null && /^(19|20|21)\d{2}$/.test(cell.text.trim())
  );
}

const REQUIRED_FIELDS = ["invoice_date", "amount", "number"] as const;

function detectColumns(sheet: TrackerSheet): {
  map: TrackerColumnMap;
  header_row: number | null;
  /** Required fields a detected header row does not name. */
  missing: FieldKey[];
} {
  for (const [row, cells] of groupByRow(nonEmptyCells(sheet))) {
    // a column title may be a bare year (e.g. 2024); any other non-text cell means a data row
    if (!cells.every((c) => c.kind === "string" || isYearTitle(c))) continue;
    const found = new Map<FieldKey, number>();
    for (const cell of cells) {
      const field = headerField(cell.text);
      if (field && !found.has(field)) found.set(field, cell.col);
    }
    if (found.size < 2) continue;
    const used = new Set(found.values());
    let spare = sheet.cells.reduce((m, c) => Math.max(m, c.col), -1) + 1;
    const missing: FieldKey[] = [];
    const required = {} as Record<(typeof REQUIRED_FIELDS)[number], number>;
    for (const field of REQUIRED_FIELDS) {
      const named = found.get(field);
      if (named !== undefined) {
        required[field] = named;
        continue;
      }
      missing.push(field);
      const positional = POSITIONAL_MAP[field];
      if (!used.has(positional)) {
        required[field] = positional;
        used.add(positional);
      } else {
        // every other column is taken: point at a column with no cells so rows surface
        // as missing_required instead of double-counting another field's cells
        required[field] = spare;
        used.add(spare);
        spare += 1;
      }
    }
    return {
      header_row: row,
      missing,
      map: {
        ...required,
        paid_date: found.get("paid_date") ?? null,
        deposit_amount: found.get("deposit_amount") ?? null,
      },
    };
  }
  return { header_row: null, map: { ...POSITIONAL_MAP }, missing: [] };
}

export function detectColumnMap(sheet: TrackerSheet): {
  map: TrackerColumnMap;
  header_row: number | null;
} {
  const { map, header_row } = detectColumns(sheet);
  return { map, header_row };
}

function assertDistinctColumns(sheet: string, map: TrackerColumnMap): void {
  const cols = Object.values(map).filter((c): c is number => c !== null);
  if (new Set(cols).size !== cols.length) {
    throw new ValidationError(`column map for sheet "${sheet}" uses the same column twice`);
  }
}

function looksLikeNumber(cell: TrackerCell | undefined): boolean {
  if (!cell || cell.kind === "error" || cell.kind === "bool") return false;
  const text = cell.text.trim();
  return text !== "" && !/\s/.test(text) && /\d/.test(text);
}

export function detectTrackerSheets(workbook: TrackerWorkbook): TrackerSheetScore[] {
  const scores = workbook.sheets.map((sheet, order) => {
    const { map, header_row } = detectColumnMap(sheet);
    const cells = nonEmptyCells(sheet);
    let score = 0;
    for (const [row, rowCells] of groupByRow(cells)) {
      if (header_row !== null && row <= header_row) continue;
      const at = (col: number) => rowCells.find((c) => c.col === col);
      const date = at(map.invoice_date);
      const amount = at(map.amount);
      const dateLike = date !== undefined && parseTrackerDateCell(date) !== null;
      const amountLike = amount !== undefined && (parseAmountCell(amount) ?? 0) > 0;
      if (dateLike && amountLike && looksLikeNumber(at(map.number))) score += 1;
    }
    return {
      order,
      value: { name: sheet.name, score, candidate_rows: score, non_empty_cells: cells.length },
    };
  });
  return scores
    .sort((a, b) => b.value.score - a.value.score || a.order - b.order)
    .map((s) => s.value);
}

// ---------------------------------------------------------------- planning

interface ParsedRow {
  plan: TrackerRowPlan;
  /** Deposit cell present on this row (kept even when the row has no paid date). */
  deposit: number | null;
}

function unparsed(sheet: string, cell: TrackerCell, reason: string): TrackerUnparsedCell {
  return { sheet, row: cell.row, col: cell.col, text: cell.text, reason };
}

/**
 * A summary row has a SUM/SUBTOTAL formula anywhere, a total/year/unpaid label as its first
 * non-empty cell, or such a text label in a row with no date in the invoice-date column
 * (a description that merely mentions "total" on a dated row is a data row).
 */
function isSummaryRow(cells: TrackerCell[], dateCol: number): boolean {
  if (cells.some((c) => c.formula !== null && SUMMARY_FORMULA_RE.test(c.formula))) return true;
  const first = cells.find(isNonEmpty);
  if (first !== undefined && SUMMARY_TEXT_RE.test(first.text)) return true;
  const dateCell = cells.find((c) => c.col === dateCol);
  const dated = dateCell !== undefined && parseTrackerDateCell(dateCell) !== null;
  return !dated && cells.some((c) => c.kind === "string" && SUMMARY_TEXT_RE.test(c.text));
}

function planSheet(
  sheet: TrackerSheet,
  map: TrackerColumnMap,
  headerRow: number | null,
  out: { rows: ParsedRow[]; unparsed: TrackerUnparsedCell[]; header: TrackerUnparsedCell[] },
): void {
  const mapped = new Set<number>(
    [map.invoice_date, map.amount, map.number, map.paid_date, map.deposit_amount].filter(
      (c): c is number => c !== null,
    ),
  );
  for (const [row, cells] of groupByRow(nonEmptyCells(sheet))) {
    if (headerRow !== null && row === headerRow) {
      for (const c of cells) out.header.push(unparsed(sheet.name, c, "header"));
      continue;
    }
    if (headerRow !== null && row < headerRow) {
      for (const c of cells) out.unparsed.push(unparsed(sheet.name, c, "before_header"));
      continue;
    }
    if (isSummaryRow(cells, map.invoice_date)) {
      for (const c of cells) out.unparsed.push(unparsed(sheet.name, c, "summary_row"));
      continue;
    }
    const at = (col: number | null) =>
      col === null ? undefined : cells.find((c) => c.col === col);
    for (const c of cells) {
      if (!mapped.has(c.col)) out.unparsed.push(unparsed(sheet.name, c, "extra_column"));
    }
    const mappedCells = cells.filter((c) => mapped.has(c.col));
    if (mappedCells.length === 0) continue;

    const plan: TrackerRowPlan = {
      sheet: sheet.name,
      row,
      status: "new",
      invoice_date: null,
      amount_cents: null,
      number: null,
      paid_date: null,
      deposit_cents: null,
      group_id: null,
    };
    const dateCell = at(map.invoice_date);
    const amountCell = at(map.amount);
    const numberCell = at(map.number);
    const numberOk =
      numberCell !== undefined && numberCell.kind !== "error" && numberCell.text.trim() !== "";
    if (!dateCell || !amountCell || !numberOk) {
      plan.status = "unparsed";
      for (const c of mappedCells) out.unparsed.push(unparsed(sheet.name, c, "missing_required"));
      out.rows.push({ plan, deposit: null });
      continue;
    }

    let failed = false;
    const fail = (cell: TrackerCell, reason: string) => {
      failed = true;
      out.unparsed.push(unparsed(sheet.name, cell, reason));
    };
    const date = parseTrackerDateCell(dateCell);
    if (date === null) fail(dateCell, "bad_date");
    else plan.invoice_date = date;
    const amount = parseAmountCell(amountCell);
    if (amount === null || amount <= 0) fail(amountCell, "bad_amount");
    else plan.amount_cents = amount;
    plan.number = numberCell.text.trim();

    const paidCell = at(map.paid_date);
    if (paidCell) {
      const paid = parseTrackerDateCell(paidCell);
      if (paid === null) fail(paidCell, "bad_date");
      else plan.paid_date = paid;
    }
    let deposit: number | null = null;
    const depositCell = at(map.deposit_amount);
    if (depositCell) {
      const parsed = parseAmountCell(depositCell);
      if (parsed === null || parsed <= 0) fail(depositCell, "bad_amount");
      else {
        deposit = parsed;
        plan.deposit_cents = parsed;
      }
    }
    if (failed) plan.status = "unparsed";
    out.rows.push({ plan, deposit });
  }
}

function proposeDeposits(
  groups: TrackerDepositGroup[],
  candidates: {
    transaction_id: number;
    date: string;
    amount_cents: number;
    remaining_cents: number;
  }[],
  importableSums?: ReadonlyMap<string, number>,
): void {
  const remaining = new Map(candidates.map((c) => [c.transaction_id, c.remaining_cents]));
  for (const group of groups) {
    if (group.paid_date === null) continue;
    const paid = group.paid_date;
    // only the rows that will be imported consume the deposit; year-excluded rows do not
    const consumes = importableSums?.get(group.id) ?? group.invoices_sum_cents;
    const matches = candidates
      .filter(
        (c) =>
          c.amount_cents === group.deposit_cents &&
          // linking allocates every invoice in full, so the deposit must cover their sum
          group.invoices_sum_cents <= group.deposit_cents &&
          Math.abs(dayDiff(c.date, paid)) <= DEPOSIT_WINDOW_DAYS &&
          (remaining.get(c.transaction_id) ?? 0) >=
            group.deposit_cents - (group.invoices_sum_cents - consumes),
      )
      .sort(
        (a, b) =>
          Math.abs(dayDiff(a.date, paid)) - Math.abs(dayDiff(b.date, paid)) ||
          a.transaction_id - b.transaction_id,
      );
    group.candidate_transaction_ids = matches.map((c) => c.transaction_id);
    const best = matches[0];
    if (best) {
      group.proposed_transaction_id = best.transaction_id;
      // one ledger deposit is never proposed twice beyond its remaining amount
      remaining.set(best.transaction_id, (remaining.get(best.transaction_id) ?? 0) - consumes);
    }
  }
}

export async function planTrackerImport(
  repos: Repositories,
  workbook: TrackerWorkbook,
  opts: TrackerImportOptions,
): Promise<TrackerImportPlanWithOwner> {
  const warnings: string[] = [];
  const scores = detectTrackerSheets(workbook);
  let selected = opts.sheets;
  if (!selected) {
    if (workbook.sheets.length === 0) selected = [];
    else if (scores[0].score > 0) selected = [{ name: scores[0].name }];
    else {
      warnings.push("no tracker-like rows found");
      selected = [{ name: workbook.sheets[0].name }];
    }
  }
  const year = opts.year === undefined ? new Date().getFullYear() : opts.year;

  const out = {
    rows: [] as ParsedRow[],
    unparsed: [] as TrackerUnparsedCell[],
    header: [] as TrackerUnparsedCell[],
  };
  const selectedNames = new Set<string>();
  for (const pick of selected) {
    const sheet = workbook.sheets.find((s) => s.name === pick.name);
    if (!sheet) throw new ValidationError(`sheet "${pick.name}" does not exist in the workbook`);
    if (selectedNames.has(sheet.name)) continue;
    selectedNames.add(sheet.name);
    const detected = detectColumns(sheet);
    const map = pick.column_map ?? detected.map;
    assertDistinctColumns(sheet.name, map);
    if (!pick.column_map) {
      for (const field of detected.missing) {
        warnings.push(`sheet "${sheet.name}": no header names the required ${field} column`);
      }
    }
    planSheet(sheet, map, detected.header_row, out);
  }
  for (const score of scores) {
    if (!selectedNames.has(score.name)) {
      warnings.push(
        `sheet "${score.name}" was not selected (${score.non_empty_cells} non-empty cells)`,
      );
    }
  }

  // status: duplicate (existing or earlier in this plan) -> excluded_year -> new
  const candidates = out.rows.filter((r) => r.plan.status === "new");
  const existing = await findExistingNumbers(
    repos,
    opts.business_id,
    candidates.map((r) => r.plan.number as string),
  );
  const firstSeen = new Map<string, TrackerRowPlan>();
  for (const { plan } of candidates) {
    const number = plan.number as string;
    const first = firstSeen.get(number);
    if (first) {
      plan.status = "duplicate";
      plan.duplicate_of = first.row;
      warnings.push(
        `invoice ${number} on sheet "${plan.sheet}" row ${plan.row + 1} duplicates sheet "${first.sheet}" row ${first.row + 1}`,
      );
      continue;
    }
    firstSeen.set(number, plan);
    if (existing.has(number)) plan.status = "duplicate";
    else if (year !== null && Number((plan.invoice_date as string).slice(0, 4)) !== year) {
      plan.status = "excluded_year";
    }
  }

  // deposit groups from rows that will actually be imported
  const byDate = new Map<string, ParsedRow[]>();
  for (const parsed of out.rows) {
    const { plan } = parsed;
    if (plan.status !== "new" && plan.status !== "excluded_year") continue;
    if (plan.paid_date === null) {
      if (plan.status !== "new") continue;
      if (parsed.deposit !== null) {
        warnings.push(
          `sheet "${plan.sheet}" row ${plan.row + 1} has a deposit amount but no paid date; no payment will be recorded`,
        );
      }
      continue;
    }
    const list = byDate.get(plan.paid_date);
    if (list) list.push(parsed);
    else byDate.set(plan.paid_date, [parsed]);
  }
  const groups: TrackerDepositGroup[] = [];
  const importableSums = new Map<string, number>();
  for (const [paidDate, members] of [...byDate.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    // year-excluded rows only join a group that also has an importable row
    if (!members.some((m) => m.plan.status === "new")) continue;
    const sum = members.reduce((n, m) => n + (m.plan.amount_cents as number), 0);
    const deposits = members.filter((m) => m.deposit !== null);
    const depositTotal = deposits.reduce((n, m) => n + (m.deposit as number), 0);
    const hasDeposit = deposits.length > 0;
    const id = `g:${paidDate}`;
    for (const m of members) m.plan.group_id = id;
    importableSums.set(
      id,
      members
        .filter((m) => m.plan.status === "new")
        .reduce((n, m) => n + (m.plan.amount_cents as number), 0),
    );
    groups.push({
      id,
      paid_date: paidDate,
      row_refs: members.map((m) => ({ sheet: m.plan.sheet, row: m.plan.row })),
      invoices_sum_cents: sum,
      deposit_cents: hasDeposit ? depositTotal : sum,
      mismatch: !hasDeposit || depositTotal !== sum,
      proposed_transaction_id: null,
      candidate_transaction_ids: [],
    });
  }
  if (groups.length > 0) {
    proposeDeposits(groups, await listDepositCandidates(repos, opts.business_id), importableSums);
  }

  return {
    rows: out.rows.map((r) => r.plan),
    groups,
    unparsed_cells: out.unparsed,
    header_cells: out.header,
    warnings,
    business_id: opts.business_id,
    customer_id: opts.customer_id,
  };
}

// ---------------------------------------------------------------- commit

/** Default: each deposit group's proposal. */
export async function commitTrackerImport(
  repos: Repositories,
  plan: TrackerImportPlan,
  opts?: { acceptGroups?: Record<string, number | null> },
): Promise<TrackerCommitResult> {
  const owner = plan as Partial<TrackerImportPlanWithOwner>;
  const businessId = owner.business_id;
  const customerId = owner.customer_id;
  if (typeof businessId !== "number" || typeof customerId !== "number") {
    throw new ValidationError("tracker import plan is missing its business or customer");
  }
  const accept = opts?.acceptGroups ?? {};

  return repos.withTransaction(async (tx) => {
    const business = await getBusiness(tx, businessId);
    if (!business) throw new ValidationError(`business ${businessId} does not exist`);
    const customer = await getCustomer(tx, customerId);
    if (!customer || customer.business_id !== businessId) {
      throw new ValidationError(`customer ${customerId} does not belong to business ${businessId}`);
    }
    const terms = effectiveTermsDays(customer, business);

    const newRows = plan.rows.filter((r) => r.status === "new");
    const existing = await findExistingNumbers(
      tx,
      businessId,
      newRows.map((r) => r.number as string),
    );
    let duplicates = plan.rows.filter((r) => r.status === "duplicate").length;
    const imported = new Map<string, number>(); // "sheet!row" -> invoice id
    const importedRows: TrackerRowPlan[] = [];
    for (const row of newRows) {
      if (existing.has(row.number as string)) {
        duplicates += 1;
        continue;
      }
      const issue = row.invoice_date as string;
      const id = await insertImportedInvoice(tx, {
        business_id: businessId,
        customer_id: customerId,
        number: row.number as string,
        issue_date: issue,
        due_date: addDays(issue, terms),
        sent_at: issue,
        amount_cents: row.amount_cents as number,
        line_description: "Imported from tracker",
        source_ref: `${row.sheet}!R${row.row + 1}`,
      });
      imported.set(`${row.sheet}!${row.row}`, id);
      importedRows.push(row);
    }

    let linked = 0;
    let unlinked = 0;
    for (const group of plan.groups) {
      const transactionId = group.id in accept ? accept[group.id] : group.proposed_transaction_id;
      for (const ref of group.row_refs) {
        const invoiceId = imported.get(`${ref.sheet}!${ref.row}`);
        if (invoiceId === undefined) continue;
        const row = plan.rows.find((r) => r.sheet === ref.sheet && r.row === ref.row);
        if (!row || group.paid_date === null) continue;
        await recordImportedPayment(tx, invoiceId, {
          amount_cents: row.amount_cents as number,
          paid_date: group.paid_date,
          transaction_id: transactionId,
        });
        if (transactionId === null) unlinked += 1;
        else linked += 1;
      }
    }

    // raise next_seq from the imported numbers that parse under the business pattern
    const currentYear = new Date().getFullYear();
    let maxSeq = 0;
    for (const row of importedRows) {
      const date = row.invoice_date as string;
      if (business.seq_reset_yearly && Number(date.slice(0, 4)) !== currentYear) continue;
      const seq = parseNumberSeq(business.number_pattern, row.number as string, {
        date,
        customerExternalId: customer.external_id,
      });
      if (seq !== null && seq > maxSeq) maxSeq = seq;
    }
    if (maxSeq > 0) await raiseNextSeq(tx, businessId, maxSeq + 1, currentYear);
    const after = await getBusiness(tx, businessId);

    return {
      imported: importedRows.length,
      duplicates,
      payments_linked: linked,
      payments_unlinked: unlinked,
      next_seq: after ? after.next_seq : business.next_seq,
    };
  });
}
