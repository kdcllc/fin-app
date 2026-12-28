/* eslint-disable @typescript-eslint/no-unused-vars -- scaffold: the parameters freeze the signature */
/** GnuCash investment accounts as staged files. Scaffold: task 04 fills the body. */
import type { GnucashBook } from "../gnucash-types";
import type { ParsedInvestmentFile } from "./import-types";

/** One staged file per stock or mutual-fund account tree of the book. */
export function gnucashInvestmentFiles(
  _book: GnucashBook,
  _bookCurrency: string,
): ParsedInvestmentFile[] {
  throw new Error("not implemented");
}
