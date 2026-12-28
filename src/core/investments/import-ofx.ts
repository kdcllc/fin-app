/* eslint-disable @typescript-eslint/no-unused-vars -- scaffold: the parameters freeze the signature */
/** OFX/QFX investment statement parser (INVSTMTRS). Scaffold: task 02 fills the bodies. */
import type { ParsedInvestmentFile } from "./import-types";

/** Parse an OFX investment statement into staged lines; unknown elements go to `unparsed`. */
export function parseInvestmentOfx(_text: string): ParsedInvestmentFile {
  throw new Error("not implemented");
}

/** True when `text` is an OFX file holding an investment statement. */
export function isInvestmentOfx(_text: string): boolean {
  throw new Error("not implemented");
}
