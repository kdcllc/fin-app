/**
 * Read QuickBooks export files for the QuickBooks page (goal quickbooks-import). File
 * access stays out of the core: `.xlsx` workbooks go through the Rust xlsx reader, every
 * other file (IIF, CSV) is read as bytes and decoded to text.
 */
import { decodeStatementBytes, type QuickbooksFileInput } from "./core";
import { readTrackerWorkbook } from "./invoice-files";
import { readStatementFile } from "./statement-file";

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read one QuickBooks export into a parser input. `.xlsx` (any case) becomes a
 * `workbook` input, anything else a `text` input.
 * @throws Error naming the file when it cannot be read (including files over the read limit)
 */
export async function readQuickbooksFile(path: string): Promise<QuickbooksFileInput> {
  const name = baseName(path);
  try {
    if (name.toLowerCase().endsWith(".xlsx")) {
      return { name, kind: "workbook", workbook: await readTrackerWorkbook(path) };
    }
    const bytes = await readStatementFile(path);
    return { name, kind: "text", text: decodeStatementBytes(bytes) };
  } catch (error) {
    const failure: Error & { cause?: unknown } = new Error(
      `Could not read ${name}: ${messageOf(error)}`,
    );
    failure.cause = error;
    throw failure;
  }
}
