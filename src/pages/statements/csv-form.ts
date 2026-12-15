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
    amount,
    invert_sign: f.invertSign,
  };
}
