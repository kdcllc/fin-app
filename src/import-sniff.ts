/**
 * Gather what the Import page's file-kind detector needs from one chosen file
 * (goal one-import-screen): the file's first bytes and, for CSV, xlsx and IIF files, what
 * the QuickBooks parser makes of it. File access stays out of the core; the decision
 * itself is `detectImportKind` in the core.
 */
import { parseQuickbooksFiles, type ImportFileSniff, type QuickbooksFileInput } from "./core";
import { readQuickbooksFile } from "./quickbooks-files";
import { readStatementFile } from "./statement-file";

/** At most this many leading bytes are kept in `headBytes`. */
const HEAD_BYTES = 64;

/** At most this many leading bytes are decoded into `textHead`. */
const TEXT_HEAD_BYTES = 256 * 1024;

/** Extensions whose content is text: decoded into `textHead`. */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set(["ofx", "qfx", "csv", "xml"]);
/** Extensions that may hold an uncompressed GnuCash XML book. */
const GNUCASH_XML_CANDIDATES: ReadonlySet<string> = new Set(["gnucash", "sql"]);

/** Extensions the QuickBooks parser is asked about. */
const QUICKBOOKS_CANDIDATES: ReadonlySet<string> = new Set(["csv", "xlsx", "iif"]);

export interface ImportSniffDeps {
  readBytes?: (path: string) => Promise<Uint8Array>;
  readQuickbooks?: (path: string) => Promise<QuickbooksFileInput>;
}

function extensionOf(path: string): string {
  const parts = path.split(/[\\/]/);
  const base = parts[parts.length - 1] ?? "";
  const dot = base.lastIndexOf(".");
  return dot < 0 ? "" : base.slice(dot + 1).toLowerCase();
}

function startsWithXml(bytes: Uint8Array): boolean {
  const prefix = "<?xml";
  return prefix.split("").every((ch, i) => bytes[i] === ch.charCodeAt(0));
}

/** The first bytes and, for text files, their decoded head; both null when unreadable. */
async function readHead(
  path: string,
  readBytes: (path: string) => Promise<Uint8Array>,
): Promise<{ headBytes: Uint8Array | null; textHead: string | null }> {
  try {
    const bytes = await readBytes(path);
    const ext = extensionOf(path);
    const isText =
      TEXT_EXTENSIONS.has(ext) || (GNUCASH_XML_CANDIDATES.has(ext) && startsWithXml(bytes));
    return {
      headBytes: bytes.slice(0, HEAD_BYTES),
      textHead: isText ? new TextDecoder("utf-8").decode(bytes.slice(0, TEXT_HEAD_BYTES)) : null,
    };
  } catch {
    return { headBytes: null, textHead: null };
  }
}

async function detectQuickbooks(
  path: string,
  readQuickbooks: (path: string) => Promise<QuickbooksFileInput>,
): Promise<ImportFileSniff["quickbooksDetected"]> {
  try {
    const input = await readQuickbooks(path);
    // An xlsx gives one source per sheet, so a report on any sheet counts.
    const detected = parseQuickbooksFiles([input]).files.map((source) => source.detected);
    if (detected.includes("journal")) return "journal";
    if (detected.includes("account_list")) return "account_list";
    if (detected.includes("iif")) return "iif";
    return "unrecognized";
  } catch {
    return null;
  }
}

/**
 * Read what `detectImportKind` needs from the file at `path`. Never throws: a file that
 * cannot be read gives `headBytes: null` and `quickbooksDetected: null`.
 */
export async function sniffImportFile(
  path: string,
  deps: ImportSniffDeps = {},
): Promise<ImportFileSniff> {
  const readBytes = deps.readBytes ?? readStatementFile;
  const readQuickbooks = deps.readQuickbooks ?? readQuickbooksFile;
  const [{ headBytes, textHead }, quickbooksDetected] = await Promise.all([
    readHead(path, readBytes),
    QUICKBOOKS_CANDIDATES.has(extensionOf(path))
      ? detectQuickbooks(path, readQuickbooks)
      : Promise.resolve(null),
  ]);
  return { name: path, headBytes, quickbooksDetected, textHead };
}
