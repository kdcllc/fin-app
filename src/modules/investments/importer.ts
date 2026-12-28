/** The investments importer: tells the Import page which files it reads and shows its review. */
import {
  guessInvestmentCsvMapping,
  isInvestmentOfx,
  parseCsvTable,
  type ImportFileSniff,
} from "../../core";
import type { ModuleImporter } from "../types";
import { InvestmentImportReview } from "./InvestmentImportReview";
import { extensionOf } from "./investment-import-helpers";

const GNUCASH_EXTENSIONS: ReadonlySet<string> = new Set(["gnucash", "sqlite", "db", "sql", "xml"]);

/** A CSV is an investment file when its header has symbol, quantity and action columns. */
function csvLooksLikeInvestments(textHead: string | null): boolean {
  if (textHead === null) return false;
  try {
    // The head may cut the last row; the header row is whole.
    const header = parseCsvTable(textHead).rows[0] ?? [];
    const { columns } = guessInvestmentCsvMapping(header, []);
    return columns.symbol !== null && columns.quantity !== null && columns.action !== null;
  } catch {
    return false;
  }
}

export function detectInvestmentFile(sniff: ImportFileSniff): "primary" | "alternative" | null {
  const ext = extensionOf(sniff.name);
  if (ext === "ofx" || ext === "qfx") {
    return sniff.textHead !== null && isInvestmentOfx(sniff.textHead) ? "primary" : null;
  }
  if (ext === "csv") return csvLooksLikeInvestments(sniff.textHead) ? "primary" : null;
  return GNUCASH_EXTENSIONS.has(ext) ? "alternative" : null;
}

export const investmentsImporter: ModuleImporter = {
  id: "investments",
  label: "Investments",
  detect: detectInvestmentFile,
  Review: InvestmentImportReview,
};
