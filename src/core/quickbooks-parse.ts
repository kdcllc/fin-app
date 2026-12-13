/**
 * QuickBooks file parser (goal quickbooks-import). Turns IIF text and QuickBooks report
 * workbooks/CSVs (Account List / Account Listing, Journal) into one `QuickbooksBook`.
 * Pure: no SQL, no I/O, no clock. Money is integer cents parsed with string arithmetic.
 *
 * Every non-blank input row ends up in `book.rows` with exactly one outcome; rows that
 * are not imported are listed in `unparsed` (with a reason) or belong to a transaction in
 * `skipped_transactions` — nothing is dropped silently.
 */
import type { TrackerSheet } from "./business-types";
import { ValidationError } from "./errors";
import type {
  QuickbooksAccount,
  QuickbooksAccountType,
  QuickbooksBook,
  QuickbooksFileInput,
  QuickbooksRowOutcome,
  QuickbooksRowRef,
  QuickbooksSkippedTransaction,
  QuickbooksSourceFile,
  QuickbooksTransaction,
  QuickbooksUnparsed,
} from "./quickbooks-types";
import { parseCsvTable } from "./statement-csv";
import { StatementParseError } from "./statement-types";

/** Normalized label (lower-cased, trimmed, internal whitespace collapsed) → account type. */
const TYPE_LABELS: ReadonlyMap<string, QuickbooksAccountType> = new Map<
  string,
  QuickbooksAccountType
>([
  ["bank", "bank"],
  ["accounts receivable", "accounts_receivable"],
  ["accounts receivable (a/r)", "accounts_receivable"],
  ["ar", "accounts_receivable"],
  ["other current asset", "other_current_asset"],
  ["other current assets", "other_current_asset"],
  ["ocasset", "other_current_asset"],
  ["fixed asset", "fixed_asset"],
  ["fixed assets", "fixed_asset"],
  ["fixasset", "fixed_asset"],
  ["other asset", "other_asset"],
  ["other assets", "other_asset"],
  ["oasset", "other_asset"],
  ["accounts payable", "accounts_payable"],
  ["accounts payable (a/p)", "accounts_payable"],
  ["ap", "accounts_payable"],
  ["credit card", "credit_card"],
  ["ccard", "credit_card"],
  ["other current liability", "other_current_liability"],
  ["other current liabilities", "other_current_liability"],
  ["ocliab", "other_current_liability"],
  ["long term liability", "long_term_liability"],
  ["long term liabilities", "long_term_liability"],
  ["long-term liabilities", "long_term_liability"],
  ["ltliab", "long_term_liability"],
  ["equity", "equity"],
  ["income", "income"],
  ["inc", "income"],
  ["other income", "other_income"],
  ["exinc", "other_income"],
  ["cost of goods sold", "cost_of_goods_sold"],
  ["cogs", "cost_of_goods_sold"],
  ["expense", "expense"],
  ["expenses", "expense"],
  ["exp", "expense"],
  ["other expense", "other_expense"],
  ["other expenses", "other_expense"],
  ["exexp", "other_expense"],
  ["non-posting", "non_posting"],
  ["nonposting", "non_posting"],
]);

/**
 * Map a QuickBooks account-type label (report wording such as "Other Current Asset" or
 * an IIF code such as "OCASSET") to a `QuickbooksAccountType`. Case-insensitive, trimmed,
 * internal whitespace collapsed; an unrecognized label is `"unknown"`.
 */
export function normalizeQuickbooksType(label: string): QuickbooksAccountType {
  const normalized = label.trim().replace(/\s+/g, " ").toLowerCase();
  return TYPE_LABELS.get(normalized) ?? "unknown";
}

// ---------------------------------------------------------------- money & dates

const MONEY_BODY = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/;

/**
 * Parse a QuickBooks money cell to integer cents with string arithmetic: `1234.56`,
 * `1,234.56`, `$1,234.56`, `-1,234.56`, `(1,234.56)` (negative), `1234.5`, `1234`.
 * Returns null for anything else (including an empty cell).
 */
export function parseQuickbooksMoney(text: string): number | null {
  let s = text.trim();
  let negative = false;
  const paren = /^\((.*)\)$/.exec(s);
  if (paren) {
    negative = true;
    s = paren[1].trim();
  }
  for (const part of ["-", "$", "-"]) {
    if (!s.startsWith(part)) continue;
    if (part === "-") {
      if (negative) return null;
      negative = true;
    }
    s = s.slice(1).trim();
  }
  const match = MONEY_BODY.exec(s);
  if (!match) return null;
  const digits = (match[1].replace(/,/g, "") + (match[2] ?? "").padEnd(2, "0")).replace(
    /^0+(?=\d)/,
    "",
  );
  if (digits.length > 15) return null;
  const cents = Number(digits);
  return negative && cents !== 0 ? -cents : cents;
}

function isRealDate(y: number, m: number, d: number): boolean {
  if (y < 1 || m < 1 || m > 12 || d < 1) return false;
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= days[m - 1];
}

function isoOf(y: number, m: number, d: number): string | null {
  if (!isRealDate(y, m, d)) return null;
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * Parse a QuickBooks date to `YYYY-MM-DD`: `MM/DD/YYYY`, `M/D/YYYY`, `MM/DD/YY`
 * (00–69 → 20xx, 70–99 → 19xx), `YYYY-MM-DD`, or an xlsx date cell's `isoDate`.
 * Returns null for anything else or an impossible calendar date.
 */
export function parseQuickbooksDate(text: string, isoDate: string | null = null): string | null {
  if (isoDate !== null) {
    const iso = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(isoDate.trim());
    return iso ? isoOf(Number(iso[1]), Number(iso[2]), Number(iso[3])) : null;
  }
  const s = text.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (iso) return isoOf(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/.exec(s);
  if (!us) return null;
  let year = Number(us[3]);
  if (us[3].length === 2) year += year < 70 ? 2000 : 1900;
  return isoOf(year, Number(us[1]), Number(us[2]));
}

// ---------------------------------------------------------------- content key

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

function fnv1a64Hex(text: string): string {
  let hash = FNV_OFFSET;
  for (const byte of new TextEncoder().encode(text)) {
    hash = ((hash ^ BigInt(byte)) * FNV_PRIME) & MASK_64;
  }
  return hash.toString(16).padStart(16, "0");
}

// ---------------------------------------------------------------- shared state

const COMPANY_FILE = /\.(qbw|qbb|qbm|qbx)$/i;
const UNRECOGNIZED = "not a QuickBooks IIF, Account List or Journal export";
const BASIS_FOOTER = /^(accrual|cash)\s+basis\b/i;
const TOTAL_LABEL = /^total$/i;

interface Cell {
  text: string;
  iso: string | null;
}

interface TableRow {
  row: number;
  cells: Cell[];
  blankBefore: boolean;
}

interface IifLine {
  row: number;
  fields: string[];
}

interface Layout {
  kind: "journal" | "account_list";
  headerIndex: number;
  cols: Map<string, number>;
}

type Prepared =
  | { kind: "empty"; file: string; sheet: string | null; reason: string }
  | { kind: "csv_error"; file: string; message: string; lines: string[] }
  | { kind: "iif"; file: string; lines: IifLine[] }
  | { kind: "table"; file: string; sheet: string | null; rows: TableRow[]; layout: Layout | null };

interface Ctx {
  file: string;
  sheet: string | null;
  unparsed: QuickbooksUnparsed[];
  outcomes: Map<number, QuickbooksRowOutcome>;
  contentCounts: Map<string, number>;
}

interface ResolvedAccount {
  key: string;
  full_name: string;
  number: string | null;
}

interface PendingLine {
  account: ResolvedAccount;
  amount: number;
  memo: string;
  row: number;
}

interface Pending {
  start: number;
  startText: string;
  idKey: string | null;
  dateText: string;
  date: string | null;
  txn_type: string;
  num: string;
  name: string;
  memo: string;
  lines: PendingLine[];
  rows: number[];
  badRows: Set<number>;
  skipReason: string | null;
  closeRow: number | null;
  closeBad: boolean;
  debitSum: number;
  creditSum: number;
}

interface ParseState {
  numbers: Set<string>;
  accounts: Map<string, QuickbooksAccount>;
  prefixNumbers: Map<string, string>;
  transactions: QuickbooksTransaction[];
  skipped: QuickbooksSkippedTransaction[];
  seen: Map<string, { where: string; row: number; hash: string | null }>;
  /** Account used by an imported line → first such line (for accounts no file defines). */
  lineAccounts: Map<string, { account: ResolvedAccount; source: QuickbooksRowRef }>;
}

function refOf(ctx: Ctx, row: number): QuickbooksRowRef {
  return { file: ctx.file, sheet: ctx.sheet, row };
}

function note(ctx: Ctx, row: number, text: string, reason: string): void {
  ctx.unparsed.push({ source: refOf(ctx, row), text, reason });
}

function setOutcome(ctx: Ctx, row: number, outcome: QuickbooksRowOutcome): void {
  ctx.outcomes.set(row, outcome);
}

function reject(ctx: Ctx, row: number, text: string, reason: string): void {
  note(ctx, row, text, reason);
  setOutcome(ctx, row, "unparsed");
}

function whereOf(ctx: Ctx): string {
  return ctx.sheet === null ? ctx.file : `${ctx.file} (${ctx.sheet})`;
}

// ---------------------------------------------------------------- accounts

function accountKey(names: string[]): string {
  return `acct:${names.map((n) => n.trim().toLowerCase()).join(":")}`;
}

/** Leading `<number> · ` (QuickBooks Desktop account-number form). */
const DOT_PREFIX = /^(\d[0-9A-Za-z.-]*)\s*·\s*(\S.*)$/;

function stripNumber(
  segment: string,
  numbers: Set<string>,
): { name: string; number: string | null } {
  const dot = DOT_PREFIX.exec(segment);
  if (dot) return { name: dot[2].trim(), number: dot[1] };
  const plain = /^(\d+)\s+(\S.*)$/.exec(segment);
  if (plain && numbers.has(plain[1])) return { name: plain[2].trim(), number: plain[1] };
  return { name: segment, number: null };
}

function resolveAccountPath(state: ParseState, raw: string): ResolvedAccount | null {
  const segments = raw.split(":").map((s) => s.trim());
  if (segments.some((s) => s === "")) return null;
  const names: string[] = [];
  let leafNumber: string | null = null;
  segments.forEach((segment, i) => {
    const { name, number } = stripNumber(segment, state.numbers);
    names.push(name);
    if (number === null) return;
    const key = accountKey(names);
    if (!state.prefixNumbers.has(key)) state.prefixNumbers.set(key, number);
    if (i === segments.length - 1) leafNumber = number;
  });
  return { key: accountKey(names), full_name: names.join(":"), number: leafNumber };
}

const CREDIT_NORMAL: ReadonlySet<QuickbooksAccountType> = new Set<QuickbooksAccountType>([
  "accounts_payable",
  "credit_card",
  "other_current_liability",
  "long_term_liability",
  "equity",
  "income",
  "other_income",
]);

interface AccountInput {
  raw: string;
  label: string;
  number: string;
  description: string;
  detail: string;
  balance: number | null;
  /** True when `balance` is debit-positive (IIF `OBAMOUNT`). */
  debitPositive: boolean;
  hidden: boolean;
}

function addAccount(
  state: ParseState,
  ctx: Ctx,
  row: number,
  text: string,
  input: AccountInput,
): void {
  const resolved = resolveAccountPath(state, input.raw);
  if (resolved === null) {
    reject(ctx, row, text, `invalid account name "${input.raw.trim()}"`);
    return;
  }
  const qbType = normalizeQuickbooksType(input.label);
  let balance = input.balance;
  if (balance !== null && input.debitPositive && CREDIT_NORMAL.has(qbType) && balance !== 0) {
    balance = -balance;
  }
  const number = input.number !== "" ? input.number : resolved.number;
  const existing = state.accounts.get(resolved.key);
  if (existing !== undefined) {
    if (existing.qb_type !== qbType) {
      reject(ctx, row, text, "duplicate account with a different type");
      return;
    }
    existing.number ??= number;
    existing.description ??= input.description === "" ? null : input.description;
    existing.detail_type ??= input.detail === "" ? null : input.detail;
    existing.balance_cents ??= balance;
    setOutcome(ctx, row, "account");
    return;
  }
  const names = resolved.full_name.split(":");
  state.accounts.set(resolved.key, {
    key: resolved.key,
    full_name: resolved.full_name,
    name: names[names.length - 1],
    parent_key: null,
    number,
    qb_type: qbType,
    qb_type_label: input.label.trim(),
    detail_type: input.detail === "" ? null : input.detail,
    description: input.description === "" ? null : input.description,
    balance_cents: balance,
    hidden: input.hidden,
    source: refOf(ctx, row),
  });
  setOutcome(ctx, row, "account");
}

// ---------------------------------------------------------------- transactions

function newPending(start: number, startText: string, idKey: string | null): Pending {
  return {
    start,
    startText,
    idKey,
    dateText: "",
    date: null,
    txn_type: "",
    num: "",
    name: "",
    memo: "",
    lines: [],
    rows: [],
    badRows: new Set<number>(),
    skipReason: null,
    closeRow: null,
    closeBad: false,
    debitSum: 0,
    creditSum: 0,
  };
}

function badLine(
  ctx: Ctx,
  t: Pending,
  row: number,
  text: string,
  reason: string,
  skip: string,
): void {
  note(ctx, row, text, reason);
  t.badRows.add(row);
  t.skipReason ??= skip;
}

function contentHash(t: Pending): string | null {
  if (t.date === null || t.badRows.size > 0) return null;
  const lines = [...t.lines].sort((a, b) =>
    a.account.key < b.account.key ? -1 : a.account.key > b.account.key ? 1 : a.amount - b.amount,
  );
  const parts = [
    t.date,
    t.txn_type,
    t.num,
    t.name,
    ...lines.map((l) => `${l.account.key}=${l.amount}`),
  ];
  return `h:${fnv1a64Hex(parts.join("|"))}`;
}

function finalize(state: ParseState, ctx: Ctx, t: Pending): void {
  let reason = t.skipReason;
  if (reason === null && t.date === null) {
    reason = t.dateText === "" ? "transaction has no date" : `invalid date "${t.dateText}"`;
  }
  if (reason === null) {
    const sum = t.lines.reduce((acc, l) => acc + l.amount, 0);
    if (t.lines.length < 2) reason = "transaction has fewer than 2 lines";
    else if (t.lines.every((l) => l.amount === 0)) reason = "all lines of the transaction are 0";
    else if (sum !== 0) reason = `unbalanced by ${sum} cents`;
  }
  const hash = contentHash(t);
  let key = t.idKey;
  if (key === null && hash !== null) {
    const n = (ctx.contentCounts.get(hash) ?? 0) + 1;
    ctx.contentCounts.set(hash, n);
    key = n === 1 ? hash : `${hash}#${n}`;
  }
  if (reason === null && key !== null) {
    const prior = state.seen.get(key);
    if (prior !== undefined) {
      reason =
        prior.hash === hash
          ? `same transaction already read from ${prior.where} row ${prior.row}`
          : `QuickBooks transaction number repeated with different lines (first in ${prior.where} row ${prior.row})`;
    }
  }
  const imported = reason === null && key !== null;
  if (imported && key !== null) {
    state.seen.set(key, { where: whereOf(ctx), row: t.start, hash });
    state.transactions.push({
      key,
      date: t.date ?? "",
      txn_type: t.txn_type,
      num: t.num,
      name: t.name,
      memo: t.memo,
      lines: t.lines.map((l) => ({
        account_key: l.account.key,
        amount_cents: l.amount,
        memo: l.memo,
        source: refOf(ctx, l.row),
      })),
      source: refOf(ctx, t.start),
    });
    for (const l of t.lines) {
      if (!state.lineAccounts.has(l.account.key)) {
        state.lineAccounts.set(l.account.key, { account: l.account, source: refOf(ctx, l.row) });
      }
    }
  } else {
    state.skipped.push({
      key,
      source: refOf(ctx, t.start),
      date: t.date,
      description: [t.txn_type, t.num, t.name, t.memo].filter((s) => s !== "").join(" | "),
      reason: reason ?? "transaction could not be read",
    });
  }
  for (const row of t.rows) {
    setOutcome(ctx, row, t.badRows.has(row) ? "unparsed" : imported ? "line" : "skipped");
  }
  if (t.closeRow !== null) {
    setOutcome(ctx, t.closeRow, t.closeBad ? "unparsed" : imported ? "recognized" : "skipped");
  }
}

// ---------------------------------------------------------------- IIF

const IIF_NAMED: Readonly<Record<string, ReadonlySet<string>>> = {
  ACCNT: new Set(["NAME", "ACCNTTYPE", "DESC", "ACCNUM", "OBAMOUNT", "HIDDEN"]),
  TRNS: new Set(["TRNSID", "TRNSTYPE", "DATE", "ACCNT", "NAME", "AMOUNT", "DOCNUM", "MEMO"]),
  SPL: new Set(["TRNSID", "TRNSTYPE", "DATE", "ACCNT", "NAME", "AMOUNT", "DOCNUM", "MEMO"]),
};

function unquoteIif(field: string): string {
  const f = field.trim();
  return f.length >= 2 && f.startsWith('"') && f.endsWith('"')
    ? f.slice(1, -1).replace(/""/g, '"')
    : f;
}

function iifText(fields: string[]): string {
  return fields
    .map((f) => f.trim())
    .filter((f) => f !== "")
    .join(" | ");
}

function iifRecordType(fields: string[]): string {
  return (fields[0] ?? "").trim().toUpperCase();
}

function processIif(state: ParseState, ctx: Ctx, lines: IifLine[]): void {
  const headers = new Map<string, string[]>();
  const firstHeaderRow = new Map<string, number>();
  const extras = new Map<string, Map<string, number>>();
  let open: Pending | null = null;

  const close = (missingEnd: boolean): void => {
    if (open === null) return;
    if (missingEnd) note(ctx, open.start, open.startText, "transaction block missing ENDTRNS");
    finalize(state, ctx, open);
    open = null;
  };

  const addLine = (t: Pending, line: IifLine, get: (col: string) => string, text: string): void => {
    t.rows.push(line.row);
    const raw = get("ACCNT");
    if (raw === "") {
      badLine(ctx, t, line.row, text, "line has no account", "line has no account");
      return;
    }
    const account = resolveAccountPath(state, raw);
    if (account === null) {
      badLine(
        ctx,
        t,
        line.row,
        text,
        `invalid account name "${raw}"`,
        "line has an invalid account",
      );
      return;
    }
    const amountText = get("AMOUNT");
    const amount = amountText === "" ? 0 : parseQuickbooksMoney(amountText);
    if (amount === null) {
      badLine(
        ctx,
        t,
        line.row,
        text,
        `invalid amount "${amountText}"`,
        "line has an invalid amount",
      );
      return;
    }
    t.lines.push({ account, amount, memo: get("MEMO"), row: line.row });
  };

  for (const line of lines) {
    const type = iifRecordType(line.fields);
    const text = iifText(line.fields);
    if (type.startsWith("!")) {
      const recordType = type.slice(1);
      headers.set(
        recordType,
        line.fields.map((f) => f.trim().toUpperCase()),
      );
      if (!firstHeaderRow.has(recordType)) firstHeaderRow.set(recordType, line.row);
      setOutcome(ctx, line.row, "recognized");
      continue;
    }
    const header = headers.get(type);
    if (header === undefined) {
      reject(ctx, line.row, text, "row before its ! header");
      continue;
    }
    const get = (col: string): string => {
      const i = header.indexOf(col);
      return i > 0 ? (line.fields[i] ?? "").trim() : "";
    };
    const named = IIF_NAMED[type];
    if (named !== undefined) {
      const counts = extras.get(type) ?? new Map<string, number>();
      extras.set(type, counts);
      line.fields.forEach((field, i) => {
        if (i === 0 || field.trim() === "") return;
        const column = i < header.length && header[i] !== "" ? header[i] : `column ${i + 1}`;
        if (named.has(column)) return;
        counts.set(column, (counts.get(column) ?? 0) + 1);
      });
    }
    switch (type) {
      case "ACCNT": {
        const name = get("NAME");
        const label = get("ACCNTTYPE");
        const ob = get("OBAMOUNT");
        if (name === "") {
          reject(ctx, line.row, text, "account row has no name");
          break;
        }
        if (label === "") {
          reject(ctx, line.row, text, "account row has no type");
          break;
        }
        const balance = ob === "" ? null : parseQuickbooksMoney(ob);
        if (ob !== "" && balance === null) {
          reject(ctx, line.row, text, `invalid amount "${ob}"`);
          break;
        }
        addAccount(state, ctx, line.row, text, {
          raw: name,
          label,
          number: get("ACCNUM"),
          description: get("DESC"),
          detail: "",
          balance,
          debitPositive: true,
          hidden: get("HIDDEN").toUpperCase() === "Y",
        });
        break;
      }
      case "TRNS": {
        close(true);
        const id = get("TRNSID");
        const t = newPending(line.row, text, id === "" ? null : `trn:${id}`);
        t.dateText = get("DATE");
        t.date = parseQuickbooksDate(t.dateText);
        t.txn_type = get("TRNSTYPE");
        t.num = get("DOCNUM");
        t.name = get("NAME");
        t.memo = get("MEMO");
        open = t;
        addLine(t, line, get, text);
        break;
      }
      case "SPL":
        if (open === null) reject(ctx, line.row, text, "SPL row outside a TRNS block");
        else addLine(open, line, get, text);
        break;
      case "ENDTRNS":
        if (open === null) {
          reject(ctx, line.row, text, "ENDTRNS row outside a TRNS block");
        } else {
          (open as Pending).closeRow = line.row;
          close(false);
        }
        break;
      default:
        reject(ctx, line.row, text, `QuickBooks ${type} list is not imported`);
    }
  }
  close(true);

  for (const [type, counts] of extras) {
    const headerRow = firstHeaderRow.get(type);
    if (headerRow === undefined) continue;
    for (const [column, count] of counts) {
      reject(
        ctx,
        headerRow,
        `${column} | ${count} non-empty cells`,
        `column "${column}" is not imported`,
      );
    }
  }
}

// ---------------------------------------------------------------- report tables

const JOURNAL_FIELDS: [string, string[]][] = [
  ["date", ["date"]],
  ["account", ["account", "account full name", "account name"]],
  ["debit", ["debit"]],
  ["credit", ["credit"]],
  ["trans", ["trans #", "trans no.", "trans no"]],
  ["type", ["transaction type", "type"]],
  ["num", ["num", "no.", "no"]],
  ["name", ["name"]],
  ["memo", ["memo/description", "memo", "description"]],
];

const LIST_FIELDS: [string, string[]][] = [
  ["name", ["account", "account name", "full name", "name"]],
  ["type", ["type", "account type"]],
  ["detail", ["detail type"]],
  ["description", ["description"]],
  ["balance", ["balance", "balance total", "total balance"]],
  ["number", ["account #", "accnt. #", "account number", "number"]],
];

function headerName(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function assignColumns(names: string[], fields: [string, string[]][]): Map<string, number> {
  const taken = new Set<number>();
  const cols = new Map<string, number>();
  for (const [field, aliases] of fields) {
    for (const alias of aliases) {
      const index = names.findIndex((n, i) => n === alias && !taken.has(i));
      if (index >= 0) {
        cols.set(field, index);
        taken.add(index);
        break;
      }
    }
  }
  return cols;
}

function detectLayout(rows: TableRow[]): Layout | null {
  for (let i = 0; i < rows.length; i++) {
    const names = rows[i].cells.map((c) => headerName(c.text));
    const journal = assignColumns(names, JOURNAL_FIELDS);
    if (["date", "account", "debit", "credit"].every((f) => journal.has(f))) {
      return { kind: "journal", headerIndex: i, cols: journal };
    }
    const list = assignColumns(names, LIST_FIELDS);
    if (list.has("name") && list.has("type")) {
      return { kind: "account_list", headerIndex: i, cols: list };
    }
  }
  return null;
}

function filled(cell: Cell | undefined): boolean {
  return cell !== undefined && (cell.text.trim() !== "" || cell.iso !== null);
}

function cellValue(cell: Cell): string {
  const text = cell.text.trim();
  return text !== "" ? text : (cell.iso ?? "");
}

function rowText(row: TableRow): string {
  return row.cells.filter(filled).map(cellValue).join(" | ");
}

function filledCount(row: TableRow): number {
  return row.cells.filter(filled).length;
}

/** Indexes (after the header) of footer rows: basis/timestamp lines and lone cells after a gap. */
function footerRows(rows: TableRow[], headerIndex: number): Set<number> {
  let lastMulti = headerIndex;
  rows.forEach((r, i) => {
    if (i > headerIndex && filledCount(r) >= 2) lastMulti = i;
  });
  const footers = new Set<number>();
  for (let i = headerIndex + 1; i < rows.length; i++) {
    if (filledCount(rows[i]) !== 1) continue;
    const text = rowText(rows[i]);
    const trailing = i > lastMulti && (rows[i].blankBefore || footers.has(i - 1));
    if (BASIS_FOOTER.test(text) || trailing) footers.add(i);
  }
  return footers;
}

function reportExtraColumns(
  ctx: Ctx,
  rows: TableRow[],
  layout: Layout,
  footers: Set<number>,
): void {
  const header = rows[layout.headerIndex];
  const named = new Set(layout.cols.values());
  const data = rows.filter((_, i) => i > layout.headerIndex && !footers.has(i));
  const width = Math.max(header.cells.length, ...data.map((r) => r.cells.length));
  for (let col = 0; col < width; col++) {
    if (named.has(col)) continue;
    const values = data.map((r) => r.cells[col]).filter(filled) as Cell[];
    if (values.length === 0) continue;
    const name = header.cells[col]?.text.trim() ?? "";
    if (col === 0 && name === "" && values.every((v) => TOTAL_LABEL.test(cellValue(v)))) continue;
    const column = name !== "" ? name : `column ${col + 1}`;
    reject(
      ctx,
      header.row,
      `${column} | ${values.length} non-empty cells`,
      `column "${column}" is not imported`,
    );
  }
}

function processJournal(
  state: ParseState,
  ctx: Ctx,
  rows: TableRow[],
  layout: Layout,
  footers: Set<number>,
): void {
  const cols = layout.cols;
  const cellAt = (r: TableRow, field: string): Cell | undefined => {
    const i = cols.get(field);
    return i === undefined ? undefined : r.cells[i];
  };
  const textAt = (r: TableRow, field: string): string => {
    const c = cellAt(r, field);
    return c === undefined ? "" : cellValue(c);
  };
  const hasTrans = cols.has("trans");
  let open: Pending | null = null;
  let afterTotal = false;

  const closeOpen = (): void => {
    if (open !== null) finalize(state, ctx, open);
    open = null;
  };

  const addLine = (t: Pending, r: TableRow, text: string): void => {
    t.rows.push(r.row);
    const raw = textAt(r, "account");
    if (raw === "") {
      badLine(ctx, t, r.row, text, "line has no account", "line has no account");
      return;
    }
    const account = resolveAccountPath(state, raw);
    if (account === null) {
      badLine(ctx, t, r.row, text, `invalid account name "${raw}"`, "line has an invalid account");
      return;
    }
    const debitText = textAt(r, "debit");
    const creditText = textAt(r, "credit");
    const debit = debitText === "" ? 0 : parseQuickbooksMoney(debitText);
    const credit = creditText === "" ? 0 : parseQuickbooksMoney(creditText);
    if (debit === null || credit === null) {
      const bad = debit === null ? debitText : creditText;
      badLine(ctx, t, r.row, text, `invalid amount "${bad}"`, "line has an invalid amount");
      return;
    }
    if (debit !== 0 && credit !== 0) {
      badLine(
        ctx,
        t,
        r.row,
        text,
        "line has both debit and credit",
        "line has both debit and credit",
      );
      return;
    }
    t.debitSum += debit;
    t.creditSum += credit;
    t.lines.push({ account, amount: debit - credit, memo: textAt(r, "memo"), row: r.row });
  };

  for (let i = layout.headerIndex + 1; i < rows.length; i++) {
    const r = rows[i];
    if (footers.has(i)) {
      setOutcome(ctx, r.row, "recognized");
      continue;
    }
    const text = rowText(r);
    if (afterTotal) {
      reject(ctx, r.row, text, "row after the report total");
      continue;
    }
    const first = r.cells.find(filled);
    if (first !== undefined && TOTAL_LABEL.test(cellValue(first))) {
      closeOpen();
      afterTotal = true;
      setOutcome(ctx, r.row, "recognized");
      continue;
    }
    const starts = hasTrans ? textAt(r, "trans") !== "" : filled(cellAt(r, "date"));
    const debitText = textAt(r, "debit");
    const creditText = textAt(r, "credit");
    if (starts) {
      closeOpen();
      const trans = textAt(r, "trans");
      const t = newPending(r.row, text, hasTrans ? `trn:${trans}` : null);
      const dateCell = cellAt(r, "date");
      t.dateText = dateCell === undefined ? "" : cellValue(dateCell);
      t.date = dateCell === undefined ? null : parseQuickbooksDate(dateCell.text, dateCell.iso);
      t.txn_type = textAt(r, "type");
      t.num = textAt(r, "num");
      t.name = textAt(r, "name");
      t.memo = textAt(r, "memo");
      open = t;
      addLine(t, r, text);
    } else if (textAt(r, "account") !== "") {
      if (open === null) reject(ctx, r.row, text, "line row outside a transaction");
      else addLine(open, r, text);
    } else if (debitText !== "" || creditText !== "") {
      if (open === null) {
        reject(ctx, r.row, text, "total row outside a transaction");
        continue;
      }
      const t: Pending = open;
      t.closeRow = r.row;
      const debit = debitText === "" ? 0 : parseQuickbooksMoney(debitText);
      const credit = creditText === "" ? 0 : parseQuickbooksMoney(creditText);
      if (debit === null || credit === null) {
        note(ctx, r.row, text, `invalid amount "${debit === null ? debitText : creditText}"`);
        t.closeBad = true;
        t.skipReason ??= "journal total does not match its lines";
      } else if (debit !== t.debitSum || credit !== t.creditSum) {
        t.skipReason ??= "journal total does not match its lines";
      }
      closeOpen();
    } else {
      reject(ctx, r.row, text, "row has no account and no amount");
    }
  }
  closeOpen();
}

function processAccountList(
  state: ParseState,
  ctx: Ctx,
  rows: TableRow[],
  layout: Layout,
  footers: Set<number>,
): void {
  const cols = layout.cols;
  const textAt = (r: TableRow, field: string): string => {
    const i = cols.get(field);
    const c = i === undefined ? undefined : r.cells[i];
    return c === undefined ? "" : cellValue(c);
  };
  const nameCol = cols.get("name") ?? 0;
  let stack: { indent: number; path: string }[] = [];
  for (let i = layout.headerIndex + 1; i < rows.length; i++) {
    const r = rows[i];
    if (footers.has(i)) {
      setOutcome(ctx, r.row, "recognized");
      continue;
    }
    const text = rowText(r);
    const rawName = (r.cells[nameCol]?.text ?? "").replace(/\s+$/, "");
    const name = rawName.trim();
    const label = textAt(r, "type");
    if (name === "" && label === "") {
      reject(ctx, r.row, text, "not an account row");
      continue;
    }
    if (name === "") {
      reject(ctx, r.row, text, "account row has no name");
      continue;
    }
    if (label === "") {
      reject(ctx, r.row, text, "account row has no type");
      continue;
    }
    const balanceText = textAt(r, "balance");
    const balance = balanceText === "" ? null : parseQuickbooksMoney(balanceText);
    if (balanceText !== "" && balance === null) {
      reject(ctx, r.row, text, `invalid amount "${balanceText}"`);
      continue;
    }
    const indent = rawName.length - rawName.trimStart().length;
    let path = name;
    if (indent === 0) {
      stack = [];
    } else if (!name.includes(":")) {
      while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
      if (stack.length > 0) path = `${stack[stack.length - 1].path}:${name}`;
    }
    stack.push({ indent, path });
    addAccount(state, ctx, r.row, text, {
      raw: path,
      label,
      number: textAt(r, "number"),
      description: textAt(r, "description"),
      detail: textAt(r, "detail"),
      balance,
      debitPositive: false,
      hidden: false,
    });
  }
}

function processTable(state: ParseState, ctx: Ctx, rows: TableRow[], layout: Layout | null): void {
  if (layout === null) {
    for (const r of rows) reject(ctx, r.row, rowText(r), UNRECOGNIZED);
    return;
  }
  for (let i = 0; i < layout.headerIndex; i++) {
    const r = rows[i];
    if (filledCount(r) === 1) setOutcome(ctx, r.row, "recognized");
    else reject(ctx, r.row, rowText(r), "row above the report header");
  }
  setOutcome(ctx, rows[layout.headerIndex].row, "recognized");
  const footers = footerRows(rows, layout.headerIndex);
  reportExtraColumns(ctx, rows, layout, footers);
  if (layout.kind === "journal") processJournal(state, ctx, rows, layout, footers);
  else processAccountList(state, ctx, rows, layout, footers);
}

// ---------------------------------------------------------------- preparing inputs

/** For each non-blank CSV record (as `parseCsvTable` counts them): is a blank record right before it? */
function csvBlankBefore(src: string, delimiter: string, expected: number): boolean[] {
  const flags: boolean[] = [];
  let inQuotes = false;
  let fieldStarted = false;
  let content = false;
  let blankSeen = false;
  const endRow = (): void => {
    if (content) {
      flags.push(blankSeen && flags.length > 0);
      blankSeen = false;
    } else {
      blankSeen = true;
    }
    content = false;
    fieldStarted = false;
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          content = true;
          i++;
        } else {
          inQuotes = false;
        }
      } else if (ch.trim() !== "") {
        content = true;
      }
      continue;
    }
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
    } else if (ch === delimiter) {
      fieldStarted = false;
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      endRow();
    } else {
      fieldStarted = true;
      if (ch.trim() !== "") content = true;
    }
  }
  endRow();
  return flags.length === expected ? flags : new Array<boolean>(expected).fill(false);
}

function prepareText(file: string, text: string): Prepared {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const physical = src.split(/\r\n|\r|\n/);
  const firstLine = physical.find((l) => l.trim() !== "");
  if (firstLine === undefined) return { kind: "empty", file, sheet: null, reason: "file is empty" };
  if (/^"?!/.test(firstLine.trimStart())) {
    const lines: IifLine[] = [];
    physical.forEach((l, i) => {
      if (l.trim() !== "") lines.push({ row: i + 1, fields: l.split("\t").map(unquoteIif) });
    });
    return { kind: "iif", file, lines };
  }
  if (src.replace(/[,;\t"\s]/g, "") === "") {
    return { kind: "empty", file, sheet: null, reason: "file is empty" };
  }
  let table;
  try {
    table = parseCsvTable(src);
  } catch (error) {
    if (!(error instanceof StatementParseError)) throw error;
    const lines = physical.filter((l) => l.trim() !== "");
    return { kind: "csv_error", file, message: error.message, lines };
  }
  const flags = csvBlankBefore(src, table.delimiter, table.rows.length);
  const rows: TableRow[] = table.rows.map((cells, i) => ({
    row: i + 1,
    cells: cells.map((t) => ({ text: t, iso: null })),
    blankBefore: flags[i],
  }));
  return { kind: "table", file, sheet: null, rows, layout: detectLayout(rows) };
}

function prepareSheet(file: string, sheet: TrackerSheet): Prepared {
  const byRow = new Map<number, Cell[]>();
  let width = 0;
  for (const c of sheet.cells) width = Math.max(width, c.col + 1);
  for (const c of sheet.cells) {
    let cells = byRow.get(c.row);
    if (cells === undefined) {
      cells = Array.from({ length: width }, () => ({ text: "", iso: null }));
      byRow.set(c.row, cells);
    }
    cells[c.col] = { text: c.text ?? "", iso: c.isoDate ?? null };
  }
  const rows: TableRow[] = [];
  let previous: number | null = null;
  for (const index of [...byRow.keys()].sort((a, b) => a - b)) {
    const cells = byRow.get(index) ?? [];
    if (!cells.some(filled)) continue;
    rows.push({
      row: index + 1,
      cells,
      blankBefore: previous !== null && index > previous + 1,
    });
    previous = index;
  }
  if (rows.length === 0)
    return { kind: "empty", file, sheet: sheet.name, reason: "sheet is empty" };
  return { kind: "table", file, sheet: sheet.name, rows, layout: detectLayout(rows) };
}

function prepare(input: QuickbooksFileInput): Prepared[] {
  if (input.kind === "text") return [prepareText(input.name, input.text)];
  if (input.workbook.sheets.length === 0) {
    return [{ kind: "empty", file: input.name, sheet: null, reason: "file is empty" }];
  }
  return input.workbook.sheets.map((sheet) => prepareSheet(input.name, sheet));
}

/** First pass: account numbers defined by list files (number columns and `·` prefixes). */
function collectListNumbers(parts: Prepared[]): Set<string> {
  const numbers = new Set<string>();
  const addPrefixes = (raw: string): void => {
    for (const segment of raw.split(":")) {
      const dot = DOT_PREFIX.exec(segment.trim());
      if (dot) numbers.add(dot[1]);
    }
  };
  for (const part of parts) {
    if (part.kind === "iif") {
      let header: string[] | undefined;
      for (const line of part.lines) {
        const type = iifRecordType(line.fields);
        if (type === "!ACCNT") header = line.fields.map((f) => f.trim().toUpperCase());
        if (type !== "ACCNT" || header === undefined) continue;
        const h = header;
        const get = (col: string): string => {
          const i = h.indexOf(col);
          return i > 0 ? (line.fields[i] ?? "").trim() : "";
        };
        if (get("ACCNUM") !== "") numbers.add(get("ACCNUM"));
        addPrefixes(get("NAME"));
      }
    } else if (part.kind === "table" && part.layout?.kind === "account_list") {
      const nameCol = part.layout.cols.get("name");
      const numberCol = part.layout.cols.get("number");
      for (const r of part.rows.slice(part.layout.headerIndex + 1)) {
        const number = numberCol === undefined ? "" : (r.cells[numberCol]?.text.trim() ?? "");
        if (number !== "") numbers.add(number);
        if (nameCol !== undefined) addPrefixes(r.cells[nameCol]?.text ?? "");
      }
    }
  }
  return numbers;
}

// ---------------------------------------------------------------- entry point

/**
 * Parse QuickBooks export files (IIF text, Account List / Account Listing and Journal
 * reports as CSV text or xlsx workbooks) into one book. Throws `ValidationError` only
 * for a QuickBooks company file name; every other problem is reported in the book.
 */
export function parseQuickbooksFiles(files: QuickbooksFileInput[]): QuickbooksBook {
  for (const f of files) {
    if (COMPANY_FILE.test(f.name.trim())) {
      throw new ValidationError(
        `${f.name} is a QuickBooks company file, which fin-app can't read. Export the Account List and Journal reports instead.`,
      );
    }
  }
  const parts = files.flatMap(prepare);
  const state: ParseState = {
    numbers: collectListNumbers(parts),
    accounts: new Map(),
    prefixNumbers: new Map(),
    transactions: [],
    skipped: [],
    seen: new Map(),
    lineAccounts: new Map(),
  };
  const sources: QuickbooksSourceFile[] = [];
  const contexts: Ctx[] = [];

  for (const part of parts) {
    const sheet = part.kind === "empty" || part.kind === "table" ? part.sheet : null;
    const ctx: Ctx = {
      file: part.file,
      sheet,
      unparsed: [],
      outcomes: new Map(),
      contentCounts: new Map(),
    };
    contexts.push(ctx);
    switch (part.kind) {
      case "empty":
        sources.push({ name: part.file, detected: "unrecognized", sheet });
        note(ctx, 1, "", part.reason);
        break;
      case "csv_error":
        sources.push({ name: part.file, detected: "unrecognized", sheet: null });
        part.lines.forEach((line, i) => {
          reject(ctx, i + 1, line.trim(), i === 0 ? part.message : "file could not be read as CSV");
        });
        break;
      case "iif":
        sources.push({ name: part.file, detected: "iif", sheet: null });
        processIif(state, ctx, part.lines);
        break;
      case "table":
        sources.push({ name: part.file, detected: part.layout?.kind ?? "unrecognized", sheet });
        processTable(state, ctx, part.rows, part.layout);
        break;
    }
  }

  // Accounts that only transaction lines name.
  for (const [key, used] of state.lineAccounts) {
    if (state.accounts.has(key)) continue;
    const names = used.account.full_name.split(":");
    state.accounts.set(key, {
      key,
      full_name: used.account.full_name,
      name: names[names.length - 1],
      parent_key: null,
      number: null,
      qb_type: "unknown",
      qb_type_label: "",
      detail_type: null,
      description: null,
      balance_cents: null,
      hidden: false,
      source: used.source,
    });
  }
  // Parents of sub-accounts, then parent keys and numbers seen only as prefixes.
  for (const account of [...state.accounts.values()]) {
    const names = account.full_name.split(":");
    for (let n = 1; n < names.length; n++) {
      const key = accountKey(names.slice(0, n));
      if (state.accounts.has(key)) continue;
      state.accounts.set(key, {
        key,
        full_name: names.slice(0, n).join(":"),
        name: names[n - 1],
        parent_key: null,
        number: null,
        qb_type: account.qb_type,
        qb_type_label: account.qb_type_label,
        detail_type: null,
        description: null,
        balance_cents: null,
        hidden: false,
        source: account.source,
      });
    }
  }
  for (const account of state.accounts.values()) {
    const names = account.full_name.split(":");
    account.parent_key = names.length > 1 ? accountKey(names.slice(0, -1)) : null;
    account.number ??= state.prefixNumbers.get(account.key) ?? null;
  }

  const byRow = <T extends { source: QuickbooksRowRef }>(a: T, b: T): number =>
    a.source.row - b.source.row;
  return {
    files: sources,
    accounts: [...state.accounts.values()].sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
    ),
    transactions: state.transactions,
    skipped_transactions: state.skipped,
    unparsed: contexts.flatMap((ctx) => [...ctx.unparsed].sort(byRow)),
    rows: contexts.flatMap((ctx) =>
      [...ctx.outcomes.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([row, outcome]) => ({ source: refOf(ctx, row), outcome })),
    ),
  };
}
