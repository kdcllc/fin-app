/* eslint-disable @typescript-eslint/no-unused-vars -- scaffold: the parameters freeze the signature */
/** Brokerage CSV parser with a saved column mapping. Scaffold: task 03 fills the bodies. */
import type { Repositories } from "../index";
import type { ParsedInvestmentFile } from "./import-types";

/** Which CSV column feeds each staged field (task 03 defines the members). */
export interface InvestmentCsvMapping {
  [field: string]: unknown;
}

/** Guess a mapping from the header row and a few sample rows. */
export function guessInvestmentCsvMapping(
  _header: string[],
  _sampleRows: string[][],
): InvestmentCsvMapping {
  throw new Error("not implemented");
}

/** Parse CSV text with a mapping into staged lines; unreadable rows go to `unparsed`. */
export function parseInvestmentCsv(
  _text: string,
  _mapping: InvestmentCsvMapping,
): ParsedInvestmentFile {
  throw new Error("not implemented");
}

/** A stable signature of the header row, the key a saved mapping is stored under. */
export function investmentCsvHeaderSignature(_header: string[]): string {
  throw new Error("not implemented");
}

/** The mapping saved for a header signature, or null. */
export async function loadInvestmentCsvMapping(
  _repos: Repositories,
  _signature: string,
): Promise<InvestmentCsvMapping | null> {
  throw new Error("not implemented");
}

/** Save a mapping under a header signature. */
export async function saveInvestmentCsvMapping(
  _repos: Repositories,
  _signature: string,
  _mapping: InvestmentCsvMapping,
): Promise<void> {
  throw new Error("not implemented");
}
