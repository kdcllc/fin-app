/**
 * Brokerage CSV parser with a saved column mapping. The mapping names the column of each staged
 * field and the vocabulary of the broker's action words. Every non-empty cell of a data row is
 * either used (its row became a staged line and its column is mapped) or listed in `unparsed`.
 *
 * The amount column is read as the net cash figure as printed; its sign is set by the kind
 * (task 01 convention), so brokers that print a buy as a positive number hash like the OFX twin.
 * Saved mappings live in the book settings store (`investments.csvMappings`, one JSON record keyed by
 * header signature): no schema change is needed for a small, per-book, non-monetary record.
 */
import type { Repositories } from "../index";
import { csvHeaderSignature, parseCsvTable } from "../statement-csv";
import {
  IMPORT_PRICE_SCALE,
  IMPORT_QUANTITY_SCALE,
  hashedLineKey,
  makeStagedLine,
  parseScaledDecimal,
  csvLineKey,
  isRealIsoDate,
  type ParsedInvestmentFile,
  type StagedInvestmentLine,
  type StagedLineKind,
  type StagedPrice,
  type StagedSecurity,
  type UnparsedItem,
} from "./import-types";

export type InvestmentCsvDateFormat =
  "YYYY-MM-DD" | "MM/DD/YYYY" | "DD/MM/YYYY" | "M/D/YY" | "D/M/YY";

/** "us": 1,234.56 ; "eu": 1.234,56. Parentheses and a trailing minus mean negative in both. */
export type InvestmentCsvNumberStyle = "us" | "eu";

export type InvestmentCsvAction = StagedLineKind | "ignore";

/** Column indexes into the header row; null = the file has no such column. */
export interface InvestmentCsvColumns {
  date: number | null;
  action: number | null;
  symbol: number | null;
  description: number | null;
  quantity: number | null;
  price: number | null;
  amount: number | null;
  fees: number | null;
  cusip: number | null;
  transaction_id: number | null;
}

export interface InvestmentCsvMapping {
  columns: InvestmentCsvColumns;
  /** Broker action word (see `normalizeActionWord`) to a staged kind or "ignore". */
  actions: Record<string, InvestmentCsvAction>;
  date_format: InvestmentCsvDateFormat;
  number_style: InvestmentCsvNumberStyle;
  /**
   * True when the amount column is the gross figure and the fees column is charged on top of it
   * (a buy costs amount + fees; a sell nets amount - fees). Default false: the amount already is
   * the net cash figure, fees included.
   */
  amountExcludesFees?: boolean;
}

export const INVESTMENT_CSV_DATE_FORMATS: InvestmentCsvDateFormat[] = [
  "YYYY-MM-DD",
  "MM/DD/YYYY",
  "DD/MM/YYYY",
  "M/D/YY",
  "D/M/YY",
];

export const INVESTMENT_CSV_ACTIONS: InvestmentCsvAction[] = [
  "buy",
  "sell",
  "dividend",
  "reinvested_dividend",
  "interest",
  "fee",
  "cash_in",
  "cash_out",
  "split",
  "ignore",
];

export const INVESTMENT_CSV_COLUMN_FIELDS: Array<keyof InvestmentCsvColumns> = [
  "date",
  "action",
  "symbol",
  "description",
  "quantity",
  "price",
  "amount",
  "fees",
  "cusip",
  "transaction_id",
];

/** Lower-case, trimmed, inner whitespace collapsed: the key of the action vocabulary. */
export function normalizeActionWord(word: string): string {
  return word.trim().replace(/\s+/g, " ").toLowerCase();
}

/** The staged kind a broker's action word most likely means, or null when it is not recognised. */
export function guessInvestmentAction(word: string): StagedLineKind | null {
  const w = normalizeActionWord(word);
  if (w === "") return null;
  if (w.includes("reinvest")) return "reinvested_dividend";
  if (w.includes("dividend") || w === "div" || w.startsWith("div ") || w.includes("distribution"))
    return "dividend";
  if (w.includes("split")) return "split";
  if (w.includes("bought") || w.includes("buy") || w.includes("purchase")) return "buy";
  if (w.includes("sold") || w.includes("sell") || w.includes("redemption")) return "sell";
  if (w.includes("interest")) return "interest";
  if (w.includes("fee") || w.includes("commission")) return "fee";
  if (w.includes("deposit") || w.includes("contribution") || w.includes("transfer in"))
    return "cash_in";
  if (w.includes("withdraw") || w.includes("transfer out")) return "cash_out";
  return null;
}

// ---------------------------------------------------------------------------
// Guess
// ---------------------------------------------------------------------------

const HEADER_RULES: Array<[keyof InvestmentCsvColumns, RegExp[]]> = [
  ["transaction_id", [/transaction id|trans(action)? ?(id|no|number)|confirm|reference|\bid\b/]],
  ["cusip", [/cusip/]],
  ["fees", [/fee|commission/]],
  ["date", [/trade date|run date|transaction date/, /date/]],
  ["action", [/action|activity|transaction type|type|transaction/]],
  ["symbol", [/symbol|ticker/]],
  ["quantity", [/quantity|shares|units/]],
  ["price", [/price/]],
  ["amount", [/net amount|^amount|amount|total|proceeds|value/]],
  ["description", [/security name|description|name|security/]],
];

function guessDateFormat(values: string[]): InvestmentCsvDateFormat {
  const nonEmpty = values.map((v) => v.trim()).filter((v) => v !== "");
  // A footer such as "Total" must not hide the layout of the real rows: look at the date-like cells.
  if (nonEmpty.some((v) => /^\d{4}-\d{2}-\d{2}$/.test(v))) return "YYYY-MM-DD";
  const parts = nonEmpty
    .map((v) => /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(v))
    .filter((m): m is RegExpExecArray => m !== null);
  const short = parts.length > 0 && parts.every((m) => m[3].length === 2);
  const secondOver12 = parts.some((m) => parseInt(m[2], 10) > 12);
  const firstOver12 = parts.some((m) => parseInt(m[1], 10) > 12);
  if (short) return firstOver12 && !secondOver12 ? "D/M/YY" : "M/D/YY";
  return firstOver12 && !secondOver12 ? "DD/MM/YYYY" : "MM/DD/YYYY";
}

/** Guess a mapping from the header row and a few sample rows. The user confirms it; nothing commits. */
export function guessInvestmentCsvMapping(
  header: string[],
  sampleRows: string[][],
): InvestmentCsvMapping {
  const columns: InvestmentCsvColumns = {
    date: null,
    action: null,
    symbol: null,
    description: null,
    quantity: null,
    price: null,
    amount: null,
    fees: null,
    cusip: null,
    transaction_id: null,
  };
  const used = new Set<number>();
  const names = header.map((h) => h.trim().toLowerCase());
  for (const [field, patterns] of HEADER_RULES) {
    for (const pattern of patterns) {
      const index = names.findIndex((n, i) => !used.has(i) && pattern.test(n));
      if (index >= 0) {
        columns[field] = index;
        used.add(index);
        break;
      }
    }
  }
  const sample = (col: number | null): string[] =>
    col === null ? [] : sampleRows.map((r) => r[col] ?? "");

  const actions: Record<string, InvestmentCsvAction> = {};
  for (const word of sample(columns.action)) {
    const key = normalizeActionWord(word);
    if (key === "" || key in actions) continue;
    const kind = guessInvestmentAction(key);
    if (kind !== null) actions[key] = kind;
  }
  const numbers = [...sample(columns.amount), ...sample(columns.price)];
  const eu = numbers.some((v) => /^[^.]*\d,\d{1,2}\)?$/.test(v.trim()) && !v.includes("."));
  return {
    columns,
    actions,
    date_format: guessDateFormat(sample(columns.date)),
    number_style: eu ? "eu" : "us",
  };
}

// ---------------------------------------------------------------------------
// Cell readers
// ---------------------------------------------------------------------------

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

function readDate(cell: string, format: InvestmentCsvDateFormat): string | null {
  const s = cell.trim();
  let y: number;
  let m: number;
  let d: number;
  if (format === "YYYY-MM-DD") {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (match === null) return null;
    [y, m, d] = [parseInt(match[1], 10), parseInt(match[2], 10), parseInt(match[3], 10)];
  } else {
    const long = format === "MM/DD/YYYY" || format === "DD/MM/YYYY";
    const match = (
      long ? /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/ : /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/
    ).exec(s);
    if (match === null) return null;
    const a = parseInt(match[1], 10);
    const b = parseInt(match[2], 10);
    y = long ? parseInt(match[3], 10) : 2000 + parseInt(match[3], 10);
    [m, d] = format === "MM/DD/YYYY" || format === "M/D/YY" ? [a, b] : [b, a];
  }
  const iso = `${String(y).padStart(4, "0")}-${pad2(m)}-${pad2(d)}`;
  return isRealIsoDate(iso) ? iso : null;
}

/** A number cell as a signed decimal string ("-1234.5"), or null when it is not a number. */
function readDecimalText(cell: string, style: InvestmentCsvNumberStyle): string | null {
  let s = cell.trim().replace(/[$€£\s]/g, "");
  let negative = false;
  const paren = /^\((.*)\)$/.exec(s);
  if (paren !== null) {
    negative = true;
    s = paren[1];
  }
  if (s.endsWith("-")) {
    negative = !negative;
    s = s.slice(0, -1);
  } else if (s.startsWith("-")) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }
  s = style === "us" ? s.replace(/,/g, "") : s.replace(/\./g, "").replace(",", ".");
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return null;
  return negative ? `-${s}` : s;
}

function readScaled(cell: string, style: InvestmentCsvNumberStyle, scale: number): bigint | null {
  const text = readDecimalText(cell, style);
  if (text === null) return null;
  const scaled = parseScaledDecimal(text, scale);
  return scaled === null ? null : BigInt(scaled);
}

function absBig(v: bigint): bigint {
  return v < 0n ? -v : v;
}

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

/** Kinds whose line must name a security. */
const NEEDS_SECURITY = new Set<StagedLineKind>(["buy", "sell", "reinvested_dividend", "split"]);
/** Kinds that move shares. */
const MOVES_SHARES = new Set<StagedLineKind>(["buy", "sell", "reinvested_dividend", "split"]);

function usedColumns(columns: InvestmentCsvColumns): Set<number> {
  const used = new Set<number>();
  for (const field of INVESTMENT_CSV_COLUMN_FIELDS) {
    const c = columns[field];
    if (c !== null) used.add(c);
  }
  return used;
}

/**
 * Parse data rows (the header excluded) with a mapping. Row numbers in locations count the header
 * as row 1. Pure; used by `parseInvestmentCsv` and by the mapping card's preview.
 */
export function parseInvestmentRows(
  header: string[],
  rows: string[][],
  mapping: InvestmentCsvMapping,
): ParsedInvestmentFile {
  const { columns } = mapping;
  const mapped = usedColumns(columns);
  const lines: StagedInvestmentLine[] = [];
  const unparsed: UnparsedItem[] = [];
  const prices: StagedPrice[] = [];
  const seenKeys = new Map<string, number>();

  const cell = (row: string[], col: number | null): string =>
    col === null ? "" : (row[col] ?? "").trim();

  rows.forEach((row, index) => {
    const rowNo = index + 2;
    const rowUnparsed = (reason: string, onlyUnmapped = false): void => {
      row.forEach((value, c) => {
        if (value.trim() === "") return;
        if (onlyUnmapped && mapped.has(c)) return;
        const name = (header[c] ?? "").trim() || `column ${c + 1}`;
        unparsed.push({
          location: `row ${rowNo}, column ${c + 1} (${name})`,
          content: onlyUnmapped ? value : `${value} [${reason}]`,
        });
      });
    };

    const word = normalizeActionWord(cell(row, columns.action));
    const action = mapping.actions[word];
    if (action === undefined) {
      rowUnparsed(word === "" ? "no action" : `action "${word}" is not mapped`);
      return;
    }
    if (action === "ignore") {
      rowUnparsed(`action "${word}" is set to ignore`);
      return;
    }
    const kind = action;
    const date = readDate(cell(row, columns.date), mapping.date_format);
    if (date === null) {
      rowUnparsed(`invalid date "${cell(row, columns.date)}"`);
      return;
    }

    const amountCell = cell(row, columns.amount);
    const amountScaled = readScaled(amountCell, mapping.number_style, 100);
    if (amountScaled === null && kind !== "split") {
      rowUnparsed(amountCell === "" ? "no amount" : `invalid amount "${amountCell}"`);
      return;
    }
    const feesCell = cell(row, columns.fees);
    const feesScaled = readScaled(feesCell, mapping.number_style, 100);
    if (feesCell !== "" && feesScaled === null) {
      rowUnparsed(`invalid fees "${feesCell}"`);
      return;
    }
    const fees = absBig(feesScaled ?? 0n);
    const extra = mapping.amountExcludesFees === true ? fees : 0n;
    const gross = absBig(amountScaled ?? 0n);
    let amount: bigint;
    switch (kind) {
      case "buy":
        amount = -(gross + extra);
        break;
      case "sell":
        amount = gross - extra;
        break;
      case "fee":
      case "cash_out":
        amount = -gross;
        break;
      case "split":
        amount = 0n;
        break;
      default:
        amount = gross;
    }

    const qtyCell = cell(row, columns.quantity);
    const qtyScaled = readScaled(qtyCell, mapping.number_style, IMPORT_QUANTITY_SCALE);
    if (qtyCell !== "" && qtyScaled === null) {
      rowUnparsed(`invalid quantity "${qtyCell}"`);
      return;
    }
    if (MOVES_SHARES.has(kind) && (qtyScaled === null || (qtyScaled === 0n && kind !== "split"))) {
      rowUnparsed("no quantity");
      return;
    }
    let quantity = "0";
    if (MOVES_SHARES.has(kind) && qtyScaled !== null) {
      quantity = (
        kind === "sell" ? -absBig(qtyScaled) : kind === "split" ? qtyScaled : absBig(qtyScaled)
      ).toString();
    }

    const priceCell = cell(row, columns.price);
    const priceScaled = readScaled(priceCell, mapping.number_style, IMPORT_PRICE_SCALE);
    if (priceCell !== "" && priceScaled === null) {
      rowUnparsed(`invalid price "${priceCell}"`);
      return;
    }

    const symbol = cell(row, columns.symbol) || null;
    const cusip = cell(row, columns.cusip) || null;
    const description = cell(row, columns.description) || null;
    let security: StagedSecurity | null = null;
    if (symbol !== null || cusip !== null || (NEEDS_SECURITY.has(kind) && description !== null)) {
      security = {
        cusip,
        symbol,
        name: description ?? symbol ?? cusip ?? "",
        kind: "stock",
      };
    }
    if (NEEDS_SECURITY.has(kind) && security === null) {
      rowUnparsed("no security (symbol, CUSIP or description)");
      return;
    }
    // The symbol of an interest, fee or cash row stays on the line (it names what the money is
    // for); a description alone does not make a security for those rows.
    if (!NEEDS_SECURITY.has(kind) && symbol === null && cusip === null) security = null;

    const memo = description !== null && security === null ? description : null;
    const base = {
      kind,
      date,
      security,
      quantity,
      amount_cents: Number(amount),
      fees_cents: Number(fees),
      memo,
      source_location: `row ${rowNo}`,
    };
    const id = cell(row, columns.transaction_id);
    let lineKey: string;
    if (id !== "") {
      lineKey = csvLineKey(id);
    } else {
      lineKey = hashedLineKey(base);
      const n = seenKeys.get(lineKey) ?? 0;
      seenKeys.set(lineKey, n + 1);
      if (n > 0) lineKey = `${lineKey}#${n}`;
    }
    lines.push(makeStagedLine({ ...base, line_key: lineKey }));
    // A price on a trade row is also a quote of that security on that day.
    if ((kind === "buy" || kind === "sell") && security !== null && priceScaled !== null) {
      const price = Number(priceScaled);
      if (price > 0 && Number.isSafeInteger(price)) {
        prices.push({ security, date, price, source: "import" });
      }
    }
    // Cells in columns the mapping does not use are listed, never dropped.
    rowUnparsed("column not mapped", true);
  });

  return {
    source: "csv",
    account_hint: null,
    lines,
    unparsed,
    ...(prices.length > 0 ? { prices } : {}),
  };
}

/** Parse CSV text with a mapping into staged lines; unreadable rows go to `unparsed`. */
export function parseInvestmentCsv(
  text: string,
  mapping: InvestmentCsvMapping,
): ParsedInvestmentFile {
  const table = parseCsvTable(text);
  return parseInvestmentRows(table.rows[0], table.rows.slice(1), mapping);
}

// ---------------------------------------------------------------------------
// Saved mappings
// ---------------------------------------------------------------------------

const SETTINGS_KEY = "investments.csvMappings";

/** A stable signature of the header row, the key a saved mapping is stored under. */
export function investmentCsvHeaderSignature(header: string[]): string {
  return csvHeaderSignature(header.map((c) => c.trim().replace(/\s+/g, " ")));
}

async function readAll(repos: Repositories): Promise<Record<string, unknown>> {
  const value = await repos.bookSettings.get(SETTINGS_KEY);
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * A stored value as a mapping, or null when it is not one: every column must be a whole number
 * index or null, every action word one of the known actions, the date format and number style
 * known. Never cast blindly: a record from an older or damaged store must not reach the parser.
 */
export function validateInvestmentCsvMapping(value: unknown): InvestmentCsvMapping | null {
  if (!isRecord(value) || !isRecord(value.columns) || !isRecord(value.actions)) return null;
  const columns = {} as InvestmentCsvColumns;
  for (const field of INVESTMENT_CSV_COLUMN_FIELDS) {
    const index = value.columns[field];
    if (index === null) columns[field] = null;
    else if (typeof index === "number" && Number.isInteger(index) && index >= 0) {
      columns[field] = index;
    } else return null;
  }
  const actions: Record<string, InvestmentCsvAction> = {};
  for (const [word, action] of Object.entries(value.actions)) {
    if (
      typeof action !== "string" ||
      !INVESTMENT_CSV_ACTIONS.includes(action as InvestmentCsvAction)
    ) {
      return null;
    }
    actions[word] = action as InvestmentCsvAction;
  }
  if (!INVESTMENT_CSV_DATE_FORMATS.includes(value.date_format as InvestmentCsvDateFormat)) {
    return null;
  }
  if (value.number_style !== "us" && value.number_style !== "eu") return null;
  if (value.amountExcludesFees !== undefined && typeof value.amountExcludesFees !== "boolean") {
    return null;
  }
  return {
    columns,
    actions,
    date_format: value.date_format as InvestmentCsvDateFormat,
    number_style: value.number_style,
    ...(value.amountExcludesFees === undefined
      ? {}
      : { amountExcludesFees: value.amountExcludesFees }),
  };
}

/**
 * The mapping saved for a header signature, with a note when one is stored but unusable (it is
 * then treated as no saved mapping).
 */
export async function loadInvestmentCsvMappingChecked(
  repos: Repositories,
  signature: string,
): Promise<{ mapping: InvestmentCsvMapping | null; note: string | null }> {
  const found = (await readAll(repos))[signature];
  if (found === undefined || found === null) return { mapping: null, note: null };
  const mapping = validateInvestmentCsvMapping(found);
  return mapping === null
    ? {
        mapping: null,
        note: "The saved column mapping for this layout could not be read and was ignored; check the columns again.",
      }
    : { mapping, note: null };
}

/** The mapping saved for a header signature, or null (also when the stored one is unusable). */
export async function loadInvestmentCsvMapping(
  repos: Repositories,
  signature: string,
): Promise<InvestmentCsvMapping | null> {
  return (await loadInvestmentCsvMappingChecked(repos, signature)).mapping;
}

/** Save a mapping under a header signature. */
export async function saveInvestmentCsvMapping(
  repos: Repositories,
  signature: string,
  mapping: InvestmentCsvMapping,
): Promise<void> {
  const all = await readAll(repos);
  await repos.bookSettings.set(SETTINGS_KEY, { ...all, [signature]: mapping });
}
