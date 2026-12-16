/**
 * Form state for the CSV column mapping and its conversion to and from a `CsvMapping`.
 * No React; pure helpers shared by the mapping card and the page.
 */
import type { CsvDateFormat, CsvMapping } from "../../core";

export type Delimiter = "," | ";" | "\t";

export interface CsvForm {
  delimiter: Delimiter;
  hasHeader: boolean;
  dateColumn: string;
  dateFormat: string;
  descriptionColumn: string;
  memoColumn: string;
  /** "" = no check number column. */
  checkColumn: string;
  /**
   * The check column was decided by the user or by a saved mapping that has the field. While it is
   * false, a header that looks like a check number column is preselected.
   */
  checkChosen: boolean;
  amountMode: "signed" | "debit_credit";
  signedColumn: string;
  debitColumn: string;
  creditColumn: string;
  invertSign: boolean;
}

export function emptyForm(delimiter: Delimiter): CsvForm {
  return {
    delimiter,
    hasHeader: true,
    dateColumn: "",
    dateFormat: "",
    descriptionColumn: "",
    memoColumn: "",
    checkColumn: "",
    checkChosen: false,
    amountMode: "signed",
    signedColumn: "",
    debitColumn: "",
    creditColumn: "",
    invertSign: false,
  };
}

export function formFromMapping(m: CsvMapping): CsvForm {
  return {
    delimiter: m.delimiter,
    hasHeader: m.has_header,
    dateColumn: String(m.date_column),
    dateFormat: m.date_format,
    descriptionColumn: String(m.description_column),
    memoColumn: m.memo_column === null ? "" : String(m.memo_column),
    // A saved null is the user's "(none)"; only a mapping without the field may be preselected.
    checkColumn:
      m.check_column === undefined || m.check_column === null ? "" : String(m.check_column),
    checkChosen: m.check_column !== undefined,
    amountMode: m.amount.kind,
    signedColumn: m.amount.kind === "signed" ? String(m.amount.column) : "",
    debitColumn: m.amount.kind === "debit_credit" ? String(m.amount.debit_column) : "",
    creditColumn: m.amount.kind === "debit_credit" ? String(m.amount.credit_column) : "",
    invertSign: m.invert_sign,
  };
}

export function mappingFromForm(f: CsvForm): CsvMapping | null {
  if (f.dateColumn === "" || f.dateFormat === "" || f.descriptionColumn === "") return null;
  let amount: CsvMapping["amount"];
  if (f.amountMode === "signed") {
    if (f.signedColumn === "") return null;
    amount = { kind: "signed", column: Number(f.signedColumn) };
  } else {
    if (f.debitColumn === "" || f.creditColumn === "") return null;
    amount = {
      kind: "debit_credit",
      debit_column: Number(f.debitColumn),
      credit_column: Number(f.creditColumn),
    };
  }
  return {
    delimiter: f.delimiter,
    has_header: f.hasHeader,
    date_column: Number(f.dateColumn),
    date_format: f.dateFormat as CsvDateFormat,
    description_column: Number(f.descriptionColumn),
    memo_column: f.memoColumn === "" ? null : Number(f.memoColumn),
    check_column: f.checkColumn !== "" ? Number(f.checkColumn) : f.checkChosen ? null : undefined,
    amount,
    invert_sign: f.invertSign,
  };
}

/** Header names (lower case, letters and digits only) that mean a check number column. */
const CHECK_HEADERS = new Set([
  "check",
  "checkno",
  "checknum",
  "checknumber",
  "checkorslip",
  "cheque",
  "chequeno",
  "chequenumber",
  "chkno",
  "chkref",
]);

function usedColumns(f: CsvForm): string[] {
  const used = [f.dateColumn, f.descriptionColumn, f.memoColumn];
  if (f.amountMode === "signed") used.push(f.signedColumn);
  else used.push(f.debitColumn, f.creditColumn);
  return used.filter((c) => c !== "");
}

/**
 * The form with a check number column preselected: only while the user has not chosen one, with
 * "First row is a header" ticked, from the first header that no other field uses. Without a match
 * (or without the tick) an earlier preselection is dropped. A column the user chose is kept, but
 * cleared when another field now uses it.
 */
export function preselectCheckColumn(form: CsvForm, firstRow: string[] | undefined): CsvForm {
  if (form.checkChosen) {
    return form.checkColumn !== "" && usedColumns(form).includes(form.checkColumn)
      ? { ...form, checkColumn: "" }
      : form;
  }
  let found = "";
  if (form.hasHeader && firstRow !== undefined) {
    const used = usedColumns(form);
    const index = firstRow.findIndex(
      (cell, i) =>
        !used.includes(String(i)) &&
        CHECK_HEADERS.has(cell.toLowerCase().replace(/[^a-z0-9]/g, "")),
    );
    if (index >= 0) found = String(index);
  }
  return found === form.checkColumn ? form : { ...form, checkColumn: found };
}
