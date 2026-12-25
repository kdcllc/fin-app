/**
 * Past-invoice xlsx import: plan one workbook holding one invoice in the user's template
 * layout, then commit confirmed plans as numbered `manual_backfill` invoices.
 *
 * Every non-empty cell of every sheet lands in exactly one of `fields` (consumed) or
 * `unparsed_cells` (surfaced) — nothing is silently dropped. Plans are plain JSON; commit
 * re-validates them and never reads workbook cells.
 */
import type {
  Customer,
  InvoiceXlsxCellMap,
  InvoiceXlsxCellRef,
  InvoiceXlsxCommitResult,
  InvoiceXlsxFilePlan,
  InvoiceXlsxLinePlan,
  NewInvoiceLine,
  TrackerCell,
  TrackerWorkbook,
} from "./business-types";
import { parseMoneyToCents, parseQuantityToMilli } from "./business-parse";
import { getBusiness, getCustomer, listCustomers, raiseNextSeq } from "./businesses";
import { ValidationError } from "../errors";
import type { Repositories } from "../index";
import { lineAmountCents } from "./invoice-math";
import { parseNumberSeq } from "./invoice-numbering";
import { createDraft, findExistingNumbers, issueInvoice } from "./invoices";
import { parseTrackerDateCell } from "./tracker-import";

/** 0-based cell positions of the standard invoice template (B3, E3, ...). */
export const DEFAULT_INVOICE_XLSX_CELL_MAP: InvoiceXlsxCellMap = {
  business_name: { row: 2, col: 1 },
  issue_date: { row: 2, col: 4 },
  number: { row: 3, col: 4 },
  customer_external_id: { row: 4, col: 4 },
  bill_to_email: { row: 5, col: 2 },
  bill_to_company: { row: 6, col: 2 },
  bill_to_address: [
    { row: 7, col: 2 },
    { row: 8, col: 2 },
  ],
  bill_to_phone: { row: 9, col: 2 },
  period_start: { row: 6, col: 4 },
  period_end: { row: 7, col: 4 },
  rate: { row: 8, col: 4 },
  total: { row: 21, col: 4 },
  line_header_row: 11,
  line_first_row: 12,
  line_columns: { date: 1, description: 2, hours: 3, amount: 4 },
};

const STOP_ROW_RE = /^\s*total( hours)?\s*:?\s*$/i;
const TOTAL_ONLY_RE = /^\s*total\s*:?\s*$/i;
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const key = (row: number, col: number): string => `${row},${col}`;

function isNonEmpty(cell: TrackerCell): boolean {
  return cell.text.trim() !== "" || cell.formula !== null;
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = ISO_RE.exec(value);
  if (!m) return false;
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return date.toISOString().slice(0, 10) === value;
}

function isCents(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

/**
 * Cents from a money cell. A numeric cell whose digits beyond the 2nd decimal are float noise
 * (a run of 0s or 9s, within 1e-6 of a whole cent) rounds to the nearest cent. String decimal
 * arithmetic only; no float multiplication.
 */
function cellCents(cell: TrackerCell): number | null {
  const exact = parseMoneyToCents(cell.text);
  if (exact !== null || cell.kind !== "number") return exact;
  const m = /^(-?)(\d+)\.(\d{2})(\d+)$/.exec(cell.text.trim());
  if (!m) return null;
  let cents = BigInt(m[2]) * 100n + BigInt(m[3]);
  const rest = m[4]; // digits beyond the 2nd decimal
  const head = rest.padEnd(6, "0").slice(0, 6);
  if (head === "000000") {
    // just above a whole cent
  } else if (head === "999999" && /[1-9]/.test(rest.slice(6))) {
    cents += 1n; // just below the next whole cent
  } else {
    return null;
  }
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const value = Number(cents);
  return m[1] === "-" && value !== 0 ? -value : value;
}

function emptyPlan(sourcePath: string, fileSha256: string, sheet: string): InvoiceXlsxFilePlan {
  return {
    source_path: sourcePath,
    file_sha256: fileSha256,
    sheet,
    status: "unparsed",
    number: null,
    issue_date: null,
    period_start: null,
    period_end: null,
    hourly_rate_cents: null,
    customer_external_id: null,
    bill_to: { email: null, company: null, address_lines: [], phone: null },
    customer_id: null,
    customer_match: "none",
    lines: [],
    total_cents: null,
    lines_total_cents: 0,
    total_mismatch: false,
    fields: [],
    unparsed_cells: [],
    warnings: [],
  };
}

/** Plans one workbook synchronously over its cells; customer/duplicate checks happen after. */
function planCells(
  workbook: TrackerWorkbook,
  sourcePath: string,
  map: InvoiceXlsxCellMap,
  sheetName: string,
): InvoiceXlsxFilePlan {
  const plan = emptyPlan(sourcePath, workbook.fileSha256, sheetName);
  const consumed = new Set<string>();
  const sheet = workbook.sheets.find((s) => s.name === sheetName);
  const cells = new Map<string, TrackerCell>();
  for (const cell of sheet?.cells ?? [])
    if (isNonEmpty(cell)) cells.set(key(cell.row, cell.col), cell);

  const consume = (cell: TrackerCell, label: string): void => {
    consumed.add(key(cell.row, cell.col));
    plan.fields.push({ label, row: cell.row, col: cell.col, text: cell.text });
  };
  const reject = (cell: TrackerCell, reason: string): void => {
    consumed.add(key(cell.row, cell.col));
    plan.unparsed_cells.push({
      sheet: sheetName,
      row: cell.row,
      col: cell.col,
      text: cell.text,
      reason,
    });
  };
  /** Reads one mapped cell: `parse` returns a value or a rejection reason. */
  const take = <T>(
    ref: InvoiceXlsxCellRef | undefined,
    label: string,
    parse: (cell: TrackerCell) => T | { reject: string },
  ): T | null => {
    if (!ref) return null;
    const cell = cells.get(key(ref.row, ref.col));
    if (!cell || consumed.has(key(ref.row, ref.col))) return null;
    if (cell.kind === "error") return (reject(cell, "error cell"), null);
    if (cell.kind === "bool") return (reject(cell, "boolean cell"), null);
    const value = parse(cell);
    if (value !== null && typeof value === "object" && "reject" in (value as object)) {
      reject(cell, (value as { reject: string }).reject);
      return null;
    }
    consume(cell, label);
    return value as T;
  };
  const text = (cell: TrackerCell): string | { reject: string } => {
    const t = cell.text.trim();
    return t === "" ? { reject: "empty text" } : t;
  };
  const date = (cell: TrackerCell): string | { reject: string } =>
    parseTrackerDateCell(cell) ?? { reject: "not a valid date" };
  const positiveMoney = (cell: TrackerCell): number | { reject: string } => {
    const cents = cellCents(cell);
    return cents === null || cents <= 0 ? { reject: "not a positive money amount" } : cents;
  };
  const nonZeroMoney = (cell: TrackerCell): number | { reject: string } => {
    const cents = cellCents(cell);
    return cents === null || cents === 0 ? { reject: "not a non-zero money amount" } : cents;
  };

  // recognised static label cells: template column headers and the labels left of the value cells
  for (const cell of cells.values())
    if (cell.row === map.line_header_row && Object.values(map.line_columns).includes(cell.col)) {
      consume(cell, "static");
    }
  for (const ref of [
    map.issue_date,
    map.number,
    map.customer_external_id,
    map.period_start,
    map.period_end,
    map.rate,
  ]) {
    const label = cells.get(key(ref.row, ref.col - 1));
    if (label && label.kind === "string" && !consumed.has(key(label.row, label.col))) {
      consume(label, "static");
    }
  }

  take(map.business_name, "business_name", text);
  plan.issue_date = take(map.issue_date, "issue_date", date);
  const numberCell = cells.get(key(map.number.row, map.number.col));
  if (numberCell) {
    plan.number = take(map.number, "number", (cell) => {
      const t = cell.text.trim();
      if (t === "") return { reject: "empty number" };
      if (cell.kind === "number" && !/^\d+$/.test(t)) return { reject: "number is not an integer" };
      return t;
    });
  }
  plan.customer_external_id = take(map.customer_external_id, "customer_external_id", text);
  plan.bill_to.email = take(map.bill_to_email, "bill_to_email", text);
  plan.bill_to.company = take(map.bill_to_company, "bill_to_company", text);
  for (const ref of map.bill_to_address) {
    const line = take(ref, "bill_to_address", text);
    if (line !== null) plan.bill_to.address_lines.push(line);
  }
  plan.bill_to.phone = take(map.bill_to_phone, "bill_to_phone", text);
  plan.period_start = take(map.period_start, "period_start", date);
  plan.period_end = take(map.period_end, "period_end", date);
  plan.hourly_rate_cents = take(map.rate, "rate", positiveMoney);

  // line table
  const cols = map.line_columns;
  const rows = [...cells.values()].map((c) => c.row);
  const lastRow = rows.reduce((a, b) => Math.max(a, b), map.line_first_row);
  let stopRow = -1;
  for (let r = map.line_first_row; r <= lastRow; r += 1) {
    const hit = [...cells.values()].some((c) => c.row === r && STOP_ROW_RE.test(c.text));
    if (hit) {
      stopRow = r;
      break;
    }
  }
  const lineEnd =
    stopRow >= 0 ? stopRow : map.total.row > map.line_first_row ? map.total.row : lastRow + 1;

  for (let r = map.line_first_row; r < lineEnd; r += 1) {
    const rowCells = [...cells.values()].filter(
      (c) => c.row === r && !consumed.has(key(c.row, c.col)),
    );
    if (rowCells.length === 0) continue;
    const at = (col: number): TrackerCell | undefined => rowCells.find((c) => c.col === col);
    const line: InvoiceXlsxLinePlan = {
      row: r,
      service_date: null,
      description: "",
      quantity_milli: null,
      unit_price_cents: null,
      amount_cents: null,
      status: "unparsed",
    };
    let rowFailed = false;
    const fail = (): void => {
      rowFailed = true;
    };
    const serviceDate = at(cols.date);
    if (serviceDate) {
      line.service_date = take({ row: r, col: cols.date }, "line.date", date);
      if (line.service_date === null) fail();
    }
    const desc = at(cols.description);
    if (desc) {
      const d = take({ row: r, col: cols.description }, "line.description", text);
      if (d === null) fail();
      else line.description = d;
    }
    const hours = at(cols.hours);
    if (hours) {
      line.quantity_milli = take({ row: r, col: cols.hours }, "line.hours", (cell) => {
        const q = parseQuantityToMilli(cell.text);
        return q === null ? { reject: "not an hours quantity" } : q;
      });
      if (line.quantity_milli === null) fail();
    }
    const amountCell = at(cols.amount);
    if (amountCell) {
      line.amount_cents = take({ row: r, col: cols.amount }, "line.amount", nonZeroMoney);
      if (line.amount_cents === null) fail();
    }
    for (const cell of rowCells) {
      if (!consumed.has(key(cell.row, cell.col))) reject(cell, "unrecognised cell in line row");
    }
    if (rowFailed) plan.warnings.push(`row ${r + 1}: a cell could not be parsed`);
    if (line.amount_cents === null && !amountCell) plan.warnings.push(`row ${r + 1}: no amount`);
    if (line.description !== "" && line.amount_cents !== null) line.status = "ok";
    if (
      line.status === "ok" &&
      line.quantity_milli !== null &&
      plan.hourly_rate_cents !== null &&
      lineAmountCents(line.quantity_milli, plan.hourly_rate_cents) === line.amount_cents
    ) {
      line.unit_price_cents = plan.hourly_rate_cents;
    } else if (line.status === "ok" && line.quantity_milli !== null) {
      plan.warnings.push(`row ${r + 1}: hours do not match the rate; imported as a fixed amount`);
    }
    plan.lines.push(line);
  }

  // total rows
  let statedTotal: number | null = null;
  let totalRow = -1;
  if (stopRow >= 0) {
    for (let r = stopRow; r <= lastRow; r += 1) {
      const rowCells = [...cells.values()].filter((c) => c.row === r);
      if (rowCells.some((c) => TOTAL_ONLY_RE.test(c.text))) {
        totalRow = r;
        break;
      }
    }
    for (const cell of [...cells.values()].filter((c) => c.row === stopRow || c.row === totalRow)) {
      if (STOP_ROW_RE.test(cell.text) && cell.kind === "string") consume(cell, "static");
    }
    for (const label of [...cells.values()].filter((c) => /^\s*total hours/i.test(c.text))) {
      take({ row: label.row, col: cols.hours }, "total_hours", (cell) => {
        const q = parseQuantityToMilli(cell.text);
        return q === null ? { reject: "not an hours quantity" } : q;
      });
    }
    if (totalRow >= 0) {
      statedTotal = take({ row: totalRow, col: cols.amount }, "total", positiveMoney);
    }
  }
  const cellTotal = take(map.total, "total", positiveMoney);
  if (statedTotal === null) statedTotal = cellTotal;
  else if (cellTotal !== null && cellTotal !== statedTotal) {
    plan.warnings.push(`Total row ${statedTotal} differs from total cell ${cellTotal}`);
  }
  plan.total_cents = statedTotal;

  // everything else is surfaced, on every sheet
  for (const sh of workbook.sheets) {
    for (const cell of sh.cells) {
      if (!isNonEmpty(cell)) continue;
      if (sh.name !== sheetName) {
        plan.unparsed_cells.push({
          sheet: sh.name,
          row: cell.row,
          col: cell.col,
          text: cell.text,
          reason: "sheet not imported",
        });
      } else if (!consumed.has(key(cell.row, cell.col))) {
        reject(cell, "unrecognised cell");
      }
    }
  }

  // totals
  let okLines = plan.lines.filter((l) => l.status === "ok");
  if (okLines.length === 0 && plan.total_cents !== null) {
    plan.lines.push({
      row: totalRow >= 0 ? totalRow : map.total.row,
      service_date: null,
      description: "Imported invoice",
      quantity_milli: null,
      unit_price_cents: null,
      amount_cents: plan.total_cents,
      status: "ok",
    });
    plan.warnings.push("No line items found; imported the stated total as one line");
    okLines = plan.lines.filter((l) => l.status === "ok");
  }
  plan.lines_total_cents = okLines.reduce((sum, l) => sum + (l.amount_cents as number), 0);
  plan.total_mismatch = plan.total_cents !== null && plan.total_cents !== plan.lines_total_cents;
  if (plan.total_mismatch) {
    plan.warnings.push(
      `Line total ${plan.lines_total_cents} does not match stated total ${plan.total_cents}`,
    );
  }
  if (plan.number === null) plan.warnings.push("invoice number missing or invalid");
  if (plan.issue_date === null) plan.warnings.push("issue date missing or invalid");
  if (okLines.length === 0) plan.warnings.push("no importable lines");
  return plan;
}

function normal(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function resolveCustomer(plan: InvoiceXlsxFilePlan, customers: Customer[]): void {
  const ext = normal(plan.customer_external_id);
  if (ext !== "") {
    const hits = customers.filter((c) => normal(c.external_id) === ext);
    if (hits.length === 1) {
      plan.customer_id = hits[0].id;
      plan.customer_match = "external_id";
      return;
    }
    if (hits.length > 1) {
      plan.warnings.push(
        `customer id "${plan.customer_external_id}" matches ${hits.length} customers`,
      );
      return;
    }
  }
  const company = normal(plan.bill_to.company);
  if (company !== "") {
    const hits = customers.filter(
      (c) => normal(c.name) === company || normal(c.company) === company,
    );
    if (hits.length === 1) {
      plan.customer_id = hits[0].id;
      plan.customer_match = "name";
      return;
    }
    if (hits.length > 1) {
      plan.warnings.push(
        `customer "${plan.bill_to.company}" is ambiguous (${hits.length} matches)`,
      );
      return;
    }
  }
  plan.warnings.push("no matching customer; choose one");
}

export async function planInvoiceXlsxImport(
  repos: Repositories,
  workbook: TrackerWorkbook,
  opts: {
    businessId: number;
    sourcePath: string;
    customerId?: number | null;
    cellMap?: InvoiceXlsxCellMap;
    sheet?: string;
  },
): Promise<InvoiceXlsxFilePlan> {
  const business = await getBusiness(repos, opts.businessId);
  if (!business) throw new ValidationError("business not found");
  let given: Customer | null = null;
  if (opts.customerId !== undefined && opts.customerId !== null) {
    given = await getCustomer(repos, opts.customerId);
    if (!given || given.business_id !== opts.businessId) {
      throw new ValidationError("customer does not belong to this business");
    }
  }
  const sheetName = opts.sheet ?? workbook.sheets[0]?.name;
  if (sheetName === undefined) {
    const plan = emptyPlan(opts.sourcePath, workbook.fileSha256, "");
    plan.warnings.push("no sheets");
    return plan;
  }
  if (!workbook.sheets.some((s) => s.name === sheetName)) {
    throw new ValidationError(`sheet "${sheetName}" not found`);
  }
  const plan = planCells(
    workbook,
    opts.sourcePath,
    opts.cellMap ?? DEFAULT_INVOICE_XLSX_CELL_MAP,
    sheetName,
  );

  if (given) {
    plan.customer_id = given.id;
    plan.customer_match = "given";
  } else {
    resolveCustomer(plan, await listCustomers(repos, opts.businessId));
  }

  const periodReversed =
    plan.period_start !== null && plan.period_end !== null && plan.period_start > plan.period_end;
  if (periodReversed) plan.warnings.push("period start is after period end");
  const nonPositive = plan.lines.some((l) => l.status === "ok") && plan.lines_total_cents <= 0;
  if (nonPositive) plan.warnings.push("total must be greater than zero");
  const blocked =
    plan.number === null ||
    plan.issue_date === null ||
    !plan.lines.some((l) => l.status === "ok") ||
    plan.total_mismatch ||
    nonPositive ||
    periodReversed;
  const existing =
    plan.number === null
      ? new Set<string>()
      : await findExistingNumbers(repos, opts.businessId, [plan.number]);
  if (plan.number !== null && existing.has(plan.number)) plan.status = "duplicate";
  else if (blocked) plan.status = "unparsed";
  else plan.status = plan.customer_id === null ? "needs_customer" : "new";
  return plan;
}

export async function planInvoiceXlsxImportBatch(
  repos: Repositories,
  items: { sourcePath: string; workbook: TrackerWorkbook }[],
  opts: { businessId: number; customerId?: number | null; cellMap?: InvoiceXlsxCellMap },
): Promise<InvoiceXlsxFilePlan[]> {
  const plans: InvoiceXlsxFilePlan[] = [];
  const firstSeen = new Map<string, string>(); // number -> source_path of the plan that kept it
  for (const item of items) {
    let plan: InvoiceXlsxFilePlan;
    try {
      plan = await planInvoiceXlsxImport(repos, item.workbook, {
        ...opts,
        sourcePath: item.sourcePath,
      });
    } catch (error) {
      if (error instanceof ValidationError && /business|customer/.test(error.message)) throw error;
      plan = emptyPlan(item.sourcePath, item.workbook.fileSha256, "");
      plan.warnings.push(
        `could not plan: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (plan.number !== null) {
      const earlier = firstSeen.get(plan.number);
      if (earlier !== undefined && plan.status !== "duplicate") {
        plan.status = "duplicate";
        plan.warnings.push(`duplicate of ${earlier}`);
      } else if (earlier === undefined) {
        firstSeen.set(plan.number, plan.source_path);
      }
    }
    plans.push(plan);
  }
  return plans;
}

type Skip = InvoiceXlsxCommitResult["skipped"][number]["reason"];

/** Returns a skip reason when the (possibly hand-edited) plan is not safe to write. */
function validatePlan(plan: InvoiceXlsxFilePlan): Skip | null {
  if (typeof plan.number !== "string" || plan.number.trim() === "") return "unparsed";
  if (!isIsoDate(plan.issue_date)) return "unparsed";
  for (const d of [plan.period_start, plan.period_end]) {
    if (d !== null && !isIsoDate(d)) return "unparsed";
  }
  if (
    plan.period_start !== null &&
    plan.period_end !== null &&
    plan.period_start > plan.period_end
  ) {
    return "unparsed";
  }
  const rate = plan.hourly_rate_cents;
  if (rate !== null && !(isCents(rate) && rate >= 0)) return "unparsed";
  if (!Array.isArray(plan.lines)) return "unparsed";
  const ok = plan.lines.filter((l) => l.status === "ok");
  if (ok.length === 0) return "unparsed";
  let sum = 0;
  for (const l of ok) {
    if (!isCents(l.amount_cents) || l.amount_cents === 0) return "unparsed";
    if (typeof l.description !== "string" || l.description.trim() === "") return "unparsed";
    if (l.service_date !== null && !isIsoDate(l.service_date)) return "unparsed";
    if (l.quantity_milli !== null && !(isCents(l.quantity_milli) && l.quantity_milli >= 0)) {
      return "unparsed";
    }
    if (l.unit_price_cents !== null) {
      if (!isCents(l.unit_price_cents) || l.unit_price_cents <= 0 || l.quantity_milli === null) {
        return "unparsed";
      }
      if (lineAmountCents(l.quantity_milli, l.unit_price_cents) !== l.amount_cents)
        return "unparsed";
    }
    sum += l.amount_cents;
  }
  if (plan.total_cents !== null && plan.total_cents !== sum) return "unparsed";
  return null;
}

function toDraftLines(plan: InvoiceXlsxFilePlan): NewInvoiceLine[] {
  return plan.lines
    .filter((l) => l.status === "ok")
    .map((l): NewInvoiceLine => {
      const amount = l.amount_cents as number;
      if (l.unit_price_cents !== null) {
        return {
          kind: "hourly",
          service_date: l.service_date,
          description: l.description,
          quantity_milli: l.quantity_milli as number,
          unit_price_cents: l.unit_price_cents,
          taxable: false,
        };
      }
      const hours = l.quantity_milli === null ? "" : ` (${l.quantity_milli / 1000} h)`;
      return {
        kind: "item",
        service_date: l.service_date,
        description: `${l.description}${hours}`,
        quantity_milli: 1000,
        unit_price_cents: amount,
        taxable: false,
      };
    });
}

export async function commitInvoiceXlsxImport(
  repos: Repositories,
  businessId: number,
  plans: InvoiceXlsxFilePlan[],
): Promise<InvoiceXlsxCommitResult> {
  const business = await getBusiness(repos, businessId);
  if (!business) throw new ValidationError("business not found");
  const created: InvoiceXlsxCommitResult["created"] = [];
  const skipped: InvoiceXlsxCommitResult["skipped"] = [];
  const imported: { number: string; date: string; externalId: string | null }[] = [];

  for (const plan of plans) {
    const skip = (reason: Skip, message?: string): void => {
      skipped.push({
        source_path: plan.source_path,
        number: plan.number ?? null,
        reason,
        ...(message === undefined ? {} : { message }),
      });
    };
    if (plan.status === "duplicate") {
      skip("duplicate_number");
      continue;
    }
    if (plan.status !== "new" && plan.status !== "needs_customer") {
      skip("unparsed");
      continue;
    }
    if (plan.customer_id === null || plan.customer_id === undefined) {
      skip("no_customer");
      continue;
    }
    const invalid = validatePlan(plan);
    if (invalid !== null) {
      skip(invalid);
      continue;
    }
    const customerId = plan.customer_id;
    const number = plan.number as string;
    const issueDate = plan.issue_date as string;
    try {
      const outcome = await repos.withTransaction(async (tx) => {
        if ((await findExistingNumbers(tx, businessId, [number])).has(number)) {
          return { id: undefined, externalId: null, reason: "duplicate_number" as const };
        }
        const customer = await getCustomer(tx, customerId);
        if (!customer || customer.business_id !== businessId)
          return { id: undefined, externalId: null, reason: "unparsed" as const };
        const draft = await createDraft(tx, {
          business_id: businessId,
          customer_id: customerId,
          source: "manual_backfill",
          number,
          issue_date: issueDate,
          period_start: plan.period_start,
          period_end: plan.period_end,
          hourly_rate_cents: plan.hourly_rate_cents,
          tax_rate_bp: 0,
          notes: null,
          terms_text: null,
          lines: toDraftLines(plan),
        });
        const issued = await issueInvoice(tx, draft.id, { issueDate });
        return { id: issued.id, externalId: customer.external_id, reason: undefined };
      });
      if (outcome.id === undefined) {
        skip(outcome.reason ?? "unparsed");
        continue;
      }
      created.push({ invoice_id: outcome.id, number, source_path: plan.source_path });
      imported.push({ number, date: issueDate, externalId: outcome.externalId });
    } catch (error) {
      skip("unparsed", error instanceof Error ? error.message : String(error));
    }
  }

  // raise the counter from the imported numbers that parse under the business pattern
  if (imported.length > 0) {
    const latestYear = imported.reduce((y, i) => Math.max(y, Number(i.date.slice(0, 4))), 0);
    const seriesYear = business.seq_year ?? latestYear;
    let maxSeq = 0;
    for (const item of imported) {
      if (business.seq_reset_yearly && Number(item.date.slice(0, 4)) !== seriesYear) continue;
      const seq = parseNumberSeq(business.number_pattern, item.number, {
        date: item.date,
        customerExternalId: item.externalId,
      });
      if (seq !== null && seq > maxSeq) maxSeq = seq;
    }
    if (maxSeq > 0) await raiseNextSeq(repos, businessId, maxSeq + 1, seriesYear);
  }
  const after = await getBusiness(repos, businessId);
  return { created, skipped, next_seq: after ? after.next_seq : business.next_seq };
}
