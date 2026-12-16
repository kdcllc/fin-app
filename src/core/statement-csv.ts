/** CSV statement parser and column mapping. Pure functions; money is integer cents via string arithmetic. */
import {
  StatementParseError,
  type AccountStatement,
  type CsvDateFormat,
  type CsvMapping,
  type CsvTable,
  type ParsedStatementFile,
  type StatementLine,
  type UnparsedLine,
} from "./statement-types";
import { checkNumberFromCsvCell } from "./check-number";

type Delimiter = "," | ";" | "\t";
const DELIMITERS: Delimiter[] = [",", ";", "\t"];

/** Count candidate delimiters outside quotes in the first non-blank record; ties and zero pick ",". */
function detectDelimiter(text: string): Delimiter {
  let counts = { ",": 0, ";": 0, "\t": 0 };
  let inQuotes = false;
  let blank = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      blank = false;
    } else if (!inQuotes && (ch === "\n" || ch === "\r")) {
      if (!blank) break;
      counts = { ",": 0, ";": 0, "\t": 0 };
    } else {
      if (ch.trim() !== "") blank = false;
      if (!inQuotes && (ch === "," || ch === ";" || ch === "\t")) counts[ch] += 1;
    }
  }
  let best: Delimiter = ",";
  for (const d of DELIMITERS) {
    if (counts[d] > counts[best]) best = d;
  }
  return DELIMITERS.filter((d) => counts[d] === counts[best]).length > 1 ? "," : best;
}

/** Split CSV text into rows; an absent delimiter is auto-detected. */
export function parseCsvTable(text: string, delimiter?: Delimiter): CsvTable {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (src.trim() === "") throw new StatementParseError("The CSV file is empty.");
  const delim = delimiter ?? detectDelimiter(src);

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStarted = false;
  let line = 1;
  let quoteLine = 1;

  const endField = (): void => {
    row.push(field);
    field = "";
    fieldStarted = false;
  };
  const endRow = (): void => {
    endField();
    if (row.some((c) => c.trim() !== "")) rows.push(row);
    row = [];
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n" || (ch === "\r" && src[i + 1] !== "\n")) line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      quoteLine = line;
    } else if (ch === delim) {
      endField();
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      endRow();
      line++;
    } else {
      field += ch;
      fieldStarted = true;
    }
  }
  if (inQuotes) {
    throw new StatementParseError(
      `The CSV file has an unterminated quoted field starting on line ${quoteLine}.`,
    );
  }
  if (field !== "" || row.length > 0 || fieldStarted) endRow();
  if (rows.length === 0) throw new StatementParseError("The CSV file is empty.");
  return { delimiter: delim, rows, header_signature: csvHeaderSignature(rows[0]) };
}

/** Lower-cased trimmed header cells joined by "|". */
export function csvHeaderSignature(row: string[]): string {
  return row.map((c) => c.trim().toLowerCase()).join("|");
}

function invalidMapping(reason: string): StatementParseError {
  return new StatementParseError(`Invalid CSV mapping: ${reason}`);
}

function validateMapping(table: CsvTable, mapping: CsvMapping): number[] {
  const cols: Array<[string, number]> = [
    ["date_column", mapping.date_column],
    ["description_column", mapping.description_column],
  ];
  if (mapping.memo_column !== null) cols.push(["memo_column", mapping.memo_column]);
  if (mapping.amount.kind === "signed") {
    cols.push(["amount column", mapping.amount.column]);
  } else {
    cols.push(["debit_column", mapping.amount.debit_column]);
    cols.push(["credit_column", mapping.amount.credit_column]);
  }
  const needed = cols.map(([, v]) => v);
  // The check column must be a valid, distinct column, but a row that ends before it is still read.
  if (mapping.check_column !== undefined && mapping.check_column !== null) {
    cols.push(["check_column", mapping.check_column]);
  }
  for (const [name, value] of cols) {
    if (!Number.isInteger(value) || value < 0) {
      throw invalidMapping(`${name} must be a non-negative integer`);
    }
  }
  if (new Set(cols.map(([, v]) => v)).size !== cols.length) {
    throw invalidMapping("columns must be distinct");
  }
  if (mapping.delimiter !== table.delimiter) {
    throw invalidMapping("delimiter does not match the parsed table");
  }
  return needed;
}

function isRealDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const dim = [
    31,
    y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return d <= dim[m - 1];
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

function parseDate(cell: string, fmt: CsvDateFormat): string | null {
  const s = cell.trim();
  let y: number;
  let m: number;
  let d: number;
  let match: RegExpMatchArray | null;
  switch (fmt) {
    case "YYYY-MM-DD":
      match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
      if (!match) return null;
      [y, m, d] = [parseInt(match[1], 10), parseInt(match[2], 10), parseInt(match[3], 10)];
      break;
    case "MM/DD/YYYY":
    case "DD/MM/YYYY": {
      match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
      if (!match) return null;
      const a = parseInt(match[1], 10);
      const b = parseInt(match[2], 10);
      y = parseInt(match[3], 10);
      [m, d] = fmt === "MM/DD/YYYY" ? [a, b] : [b, a];
      break;
    }
    default: {
      match = /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/.exec(s);
      if (!match) return null;
      const a = parseInt(match[1], 10);
      const b = parseInt(match[2], 10);
      y = 2000 + parseInt(match[3], 10);
      [m, d] = fmt === "M/D/YY" ? [a, b] : [b, a];
    }
  }
  if (!isRealDate(y, m, d)) return null;
  return `${String(y).padStart(4, "0")}-${pad2(m)}-${pad2(d)}`;
}

/** Parse a money cell to signed integer cents using string arithmetic; null when invalid. */
function parseAmountCents(cell: string): number | null {
  let s = cell.trim().replace(/[$\s]/g, "");
  let negative = false;
  const paren = /^\((.*)\)$/.exec(s);
  if (paren) {
    negative = true;
    s = paren[1];
  }
  if (s.startsWith("-")) {
    if (negative) return null;
    negative = true;
    s = s.slice(1);
  } else if (s.endsWith("-")) {
    if (negative) return null;
    negative = true;
    s = s.slice(0, -1);
  }
  let intPart: string;
  let frac = "";
  if (!s.includes(".")) {
    const dec = /^(\d+),(\d{1,2})$/.exec(s);
    if (dec) {
      intPart = dec[1];
      frac = dec[2];
    } else if (/^(\d{1,3}(,\d{3})+|\d+)$/.test(s)) {
      intPart = s.replace(/,/g, "");
    } else {
      return null;
    }
  } else {
    const m = /^(\d{1,3}(?:,\d{3})+|\d*)\.(\d*)$/.exec(s);
    if (!m) return null;
    intPart = m[1].replace(/,/g, "");
    frac = m[2];
  }
  if (intPart === "" && frac === "") return null;
  if (frac.length > 2) {
    if (!/^0+$/.test(frac.slice(2))) return null;
    frac = frac.slice(0, 2);
  }
  const digits = (intPart + frac.padEnd(2, "0")).replace(/^0+(?=\d)/, "");
  if (digits.length > 15) return null;
  const cents = parseInt(digits, 10);
  return negative ? -cents : cents;
}

/**
 * Whether a saved mapping fits a table. With a header row the saved signature must be non-empty
 * and equal the table's; without one, every used column must exist in the first row and that
 * row's date and amount cells must parse.
 */
export function csvMappingFitsTable(
  table: CsvTable,
  mapping: CsvMapping,
  headerSignature: string,
): boolean {
  if (mapping.has_header) {
    return headerSignature !== "" && headerSignature === table.header_signature;
  }
  const first = table.rows[0];
  if (first === undefined) return false;
  const columns = [mapping.date_column, mapping.description_column];
  if (mapping.memo_column !== null) columns.push(mapping.memo_column);
  if (mapping.amount.kind === "signed") columns.push(mapping.amount.column);
  else columns.push(mapping.amount.debit_column, mapping.amount.credit_column);
  if (columns.some((c) => !Number.isInteger(c) || c < 0 || c >= first.length)) return false;
  if (parseDate(first[mapping.date_column], mapping.date_format) === null) return false;
  if (mapping.amount.kind === "signed") {
    return parseAmountCents(first[mapping.amount.column]) !== null;
  }
  return (
    parseAmountCents(first[mapping.amount.debit_column]) !== null ||
    parseAmountCents(first[mapping.amount.credit_column]) !== null
  );
}

/** Apply a column mapping to a parsed table; unmappable rows are surfaced as unparsed. */
export function applyCsvMapping(table: CsvTable, mapping: CsvMapping): ParsedStatementFile {
  const referenced = validateMapping(table, mapping);
  const needed = Math.max(...referenced) + 1;
  const lines: StatementLine[] = [];
  const unparsed: UnparsedLine[] = [];
  const seen = new Map<string, number>();
  // With a check column: the keys the lines had while that column was mapped as the memo.
  const seenAsMemo = new Map<string, number>();
  const checkColumn = mapping.check_column ?? null;
  let negativeSeen = false;

  table.rows.forEach((cells, index) => {
    if (mapping.has_header && index === 0) return;
    const location = `row ${index + 1}`;
    const raw = cells.join(table.delimiter);
    const bad = (reason: string): void => {
      unparsed.push({ raw, reason, location });
    };
    if (cells.length < needed) {
      bad(`row has ${cells.length} columns; the mapping needs ${needed}`);
      return;
    }
    if (mapping.amount.kind === "signed") {
      // Read before the date check: a row with a bad date still shows that the column has signs.
      const signed = parseAmountCents(cells[mapping.amount.column]) ?? 0;
      if (mapping.invert_sign ? signed > 0 : signed < 0) negativeSeen = true;
    }
    const date = parseDate(cells[mapping.date_column], mapping.date_format);
    if (date === null) {
      bad(`invalid date '${cells[mapping.date_column]}' for format ${mapping.date_format}`);
      return;
    }
    let cents: number | null;
    if (mapping.amount.kind === "signed") {
      const cell = cells[mapping.amount.column];
      cents = parseAmountCents(cell);
      if (cents === null) {
        bad(`invalid amount '${cell}'`);
        return;
      }
    } else {
      const debitCell = cells[mapping.amount.debit_column];
      const creditCell = cells[mapping.amount.credit_column];
      const hasDebit = debitCell.trim() !== "";
      const hasCredit = creditCell.trim() !== "";
      if (hasDebit && hasCredit) {
        bad("both debit and credit are filled");
        return;
      }
      if (!hasDebit && !hasCredit) {
        bad("no amount");
        return;
      }
      const cell = hasCredit ? creditCell : debitCell;
      const value = parseAmountCents(cell);
      if (value === null) {
        bad(`invalid amount '${cell}'`);
        return;
      }
      cents = hasCredit ? value : -Math.abs(value);
    }
    if (mapping.invert_sign) cents = -cents;
    const amount = cents === 0 ? 0 : cents;
    const payee = cells[mapping.description_column].trim() || null;
    const memo = mapping.memo_column === null ? null : cells[mapping.memo_column].trim() || null;
    const base = `csv:${date}|${amount}|${payee ?? ""}|${memo ?? ""}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const line: StatementLine = {
      line_key: `${base}|${n}`,
      date,
      amount_cents: amount,
      payee,
      memo,
      check_number: null,
      raw,
    };
    if (checkColumn !== null) {
      const cell = (cells[checkColumn] ?? "").trim();
      line.check_number = checkNumberFromCsvCell(cell);
      // Statements imported while this column was the memo carry that key: the cell as the memo.
      const asMemo = `csv:${date}|${amount}|${payee ?? ""}|${cell}`;
      const m = seenAsMemo.get(asMemo) ?? 0;
      seenAsMemo.set(asMemo, m + 1);
      const previous = `${asMemo}|${m}`;
      if (previous !== line.line_key) line.previous_line_key = previous;
    }
    lines.push(line);
  });

  // Two or more lines and not one negative amount: the file may leave out the direction.
  if (mapping.amount.kind === "signed" && lines.length >= 2 && !negativeSeen) {
    for (const line of lines) line.direction_uncertain = true;
  }

  const dates = lines.map((l) => l.date).sort();
  const stmt: AccountStatement = {
    key: null,
    currency: null,
    period_start: dates.length > 0 ? dates[0] : null,
    period_end: dates.length > 0 ? dates[dates.length - 1] : null,
    ledger_balance: null,
    lines,
    unparsed,
  };
  return { format: "csv", statements: [stmt], file_unparsed: [] };
}
