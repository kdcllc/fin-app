/**
 * Receipt library on disk: read a receipt's text (PDF text, OCR for scanned pages and photos),
 * read its fields, archive it under `receipts/<business or Personal>/<year>/`, record it and
 * rewrite `receipts/index.csv`. No SQL here; database access goes through the core repositories.
 */
import { invoke } from "@tauri-apps/api/core";
import {
  buildReceiptsIndexCsv,
  extractReceiptFields,
  loadPayeeMatchContext,
  matchPayee,
  receiptFileName,
  coversEveryPage,
  receiptFileTarget,
  receiptFolder,
  receiptPartName,
  receiptRangeText,
  type PdfTextPage,
  type ReceiptPageRange,
  type ReceiptRow,
  type ReceiptScanPage,
  type Receipt,
  type Repositories,
} from "./core";
import {
  archiveFile,
  readDocumentLayout,
  readDocumentPages,
  renameLibraryFile,
  writeIndex,
} from "./bill-library";

/** File types the Add Receipts picker offers. */
export const RECEIPT_EXTENSIONS = ["pdf", "png", "jpg", "jpeg"];
const IMAGE = /\.(png|jpe?g)$/i;

export type ReceiptRepos = Pick<
  Repositories,
  "receipts" | "payees" | "payeeAliases" | "withTransaction"
>;

export interface ReceiptText {
  text: string;
  pageCount: number | null;
  pagesUnread: number;
  /** Why no text could be read (OCR not installed, unreadable file), when it could not. */
  problem?: string;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function runsText(page: PdfTextPage): string {
  const runs = [...page.runs].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: string[] = [];
  let lastY: number | null = null;
  let line: string[] = [];
  for (const run of runs) {
    const t = run.text.trim();
    if (t === "") continue;
    if (lastY !== null && Math.abs(run.y - lastY) > Math.max(run.font_size, 1) / 2) {
      lines.push(line.join(" "));
      line = [];
    }
    line.push(t);
    lastY = run.y;
  }
  if (line.length > 0) lines.push(line.join(" "));
  return lines.join("\n");
}

/** Text of a receipt file: PDF pages (OCR for empty ones) or OCR of a photo. */
export async function readReceiptText(path: string): Promise<ReceiptText> {
  if (IMAGE.test(path)) {
    try {
      const page = await invoke<PdfTextPage>("ocr_image_file", { path });
      const text = runsText(page);
      return text.trim() === ""
        ? { text: "", pageCount: 1, pagesUnread: 1, problem: "No text was found in the photo." }
        : { text, pageCount: 1, pagesUnread: 0 };
    } catch (e) {
      return { text: "", pageCount: 1, pagesUnread: 1, problem: messageOf(e) };
    }
  }
  const pages = await readDocumentPages(path);
  return {
    text: pages.pages.map((p) => p.text).join("\n\n"),
    pageCount: pages.pageCount,
    pagesUnread: pages.pagesUnread,
    problem:
      pages.error ??
      (pages.pagesUnread > 0 ? `${pages.pagesUnread} page(s) could not be read.` : undefined),
  };
}

export interface AddReceiptResult {
  receipt: Receipt;
  added: boolean;
  /** Text-reading or index problem worth showing; the receipt was still saved. */
  warning?: string;
}

/** Rewrite `receipts/index.csv` from the database. */
export async function rewriteReceiptsIndex(repos: Pick<Repositories, "receipts">): Promise<void> {
  const rows = await repos.receipts.list();
  await writeIndex({ area: "receipts", csvText: buildReceiptsIndexCsv(rows) });
}

interface SaveReceiptInput {
  source: { path: string } | { base64: string };
  /** Name shown as the receipt's original file name. */
  originalName: string;
  ext: string;
  text: string;
  pageCount: number | null;
  pagesUnread: number;
  problem?: string;
}

/** Guess the fields and payee, archive the bytes and insert the row (no index rewrite). */
async function saveReceipt(
  repos: ReceiptRepos,
  input: SaveReceiptInput,
  business: { id: number; name: string } | null,
  transactionId: number | null,
): Promise<AddReceiptResult> {
  const fields = extractReceiptFields(input.text);
  let payeeId: number | null = null;
  let payeeName: string | null = null;
  if (fields.merchant !== null) {
    const { payees, aliasByKey } = await loadPayeeMatchContext(repos as Repositories, [
      fields.merchant,
    ]);
    payeeId = matchPayee(fields.merchant, payees, aliasByKey).payee_id;
    payeeName = payees.find((p) => p.id === payeeId)?.name ?? null;
  }
  const archive = await archiveFile({
    source: input.source,
    area: "receipts",
    folder: receiptFolder(business?.name ?? null, fields.date),
    // Named as the receipt is listed: the matched payee, else the merchant read.
    targetName: receiptFileName(fields.date, payeeName ?? fields.merchant, input.ext),
  });
  const { receipt, added } = await repos.receipts.insert({
    business_id: business?.id ?? null,
    payee_id: payeeId,
    merchant: fields.merchant,
    receipt_date: fields.date,
    total_cents: fields.totalCents,
    transaction_id: transactionId,
    archived_path: archive.relativePath,
    sha256: archive.sha256,
    original_name: input.originalName,
    text: input.text,
    page_count: input.pageCount,
    pages_unread: input.pagesUnread,
  });
  let warning = input.problem;
  if (!added) warning = "This file is already in the receipt library.";
  else if (transactionId !== null && receipt.transaction_id !== transactionId) {
    await repos.receipts.setTransaction(receipt.id, transactionId);
  }
  return { receipt, added, warning };
}

async function rewriteIndexWarning(
  repos: ReceiptRepos,
  warning: string | undefined,
): Promise<string | undefined> {
  try {
    await rewriteReceiptsIndex(repos);
    return warning;
  } catch (e) {
    if (warning?.includes("receipts/index.csv")) return warning;
    return [warning, `receipts/index.csv could not be updated: ${messageOf(e)}`]
      .filter(Boolean)
      .join(" ");
  }
}

function extOf(path: string): string {
  const name = fileNameOf(path);
  return name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
}

function fileNameOf(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/**
 * Add one receipt file: read it, guess merchant/date/total and the payee, archive it and save
 * it for `business` (null = personal), optionally already linked to `transactionId`.
 */
export async function addReceiptFile(
  repos: ReceiptRepos,
  path: string,
  business: { id: number; name: string } | null,
  transactionId: number | null = null,
): Promise<AddReceiptResult> {
  const name = fileNameOf(path);
  const read = await readReceiptText(path);
  const result = await saveReceipt(
    repos,
    {
      source: { path },
      originalName: name,
      ext: name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "",
      text: read.text,
      pageCount: read.pageCount,
      pagesUnread: read.pagesUnread,
      problem: read.problem,
    },
    business,
    transactionId,
  );
  return { ...result, warning: await rewriteIndexWarning(repos, result.warning) };
}

/** A multi-page PDF read once, so its pages can be shown and split without reading it again. */
export interface ReceiptScan {
  path: string;
  /** The name receipts cut from it are called after (`scan.pdf (page 2)`). */
  name: string;
  /** A PDF, or a photo (PNG or JPEG) read as one page. */
  kind: "pdf" | "image";
  pageCount: number;
  /** Text of each page that could be read (page_no is 1-based), with where it sits. */
  pages: ReceiptScanPage[];
  /** Why some or all pages could not be read, when they could not. */
  problem?: string;
}

const SCAN_IMAGE = /\.(png|jpe?g)$/i;

/** Whether a receipt file can be read as a scan and split (a PDF or a PNG/JPEG photo). */
export function isSplittableReceiptFile(path: string): boolean {
  return /\.pdf$/i.test(path) || SCAN_IMAGE.test(path);
}

/**
 * Read a PDF's pages, or a photo as one page, once, for splitting and saving. Null when the
 * file is another type or the PDF could not be opened: add it with `addReceiptFile`, which
 * records why it could not be read. A photo whose text could not be read is still a scan
 * (its boxes can be drawn by hand).
 */
export async function readReceiptScan(path: string, name?: string): Promise<ReceiptScan | null> {
  const shown = name ?? fileNameOf(path);
  if (SCAN_IMAGE.test(path)) {
    try {
      const page = await invoke<PdfTextPage>("ocr_image_file", { path });
      const text = runsText(page);
      if (text.trim() === "") {
        return {
          path,
          name: shown,
          kind: "image",
          pageCount: 1,
          pages: [],
          problem: "No text was found in the photo.",
        };
      }
      const laidOut = { page_no: 1, text, width: page.width, height: page.height, runs: page.runs };
      return { path, name: shown, kind: "image", pageCount: 1, pages: [laidOut] };
    } catch (e) {
      return { path, name: shown, kind: "image", pageCount: 1, pages: [], problem: messageOf(e) };
    }
  }
  if (!/\.pdf$/i.test(path)) return null;
  const doc = await readDocumentLayout(path);
  if (doc.pageCount === null || doc.pageCount < 1) return null;
  return {
    path,
    name: shown,
    kind: "pdf",
    pageCount: doc.pageCount,
    pages: doc.pages,
    problem: doc.pagesUnread > 0 ? `${doc.pagesUnread} page(s) could not be read.` : undefined,
  };
}

/** A picture of one page of a scan (PNG bytes), for the split window. */
export async function scanPagePicture(scan: ReceiptScan, pageIndex: number): Promise<Uint8Array> {
  const result =
    scan.kind === "image"
      ? await invoke<unknown>("image_preview_png", { path: scan.path, maxSide: 800 })
      : await invoke<unknown>("pdf_render_page", { path: scan.path, pageIndex, dpi: 72 });
  if (result instanceof Uint8Array) return result;
  if (result instanceof ArrayBuffer) return new Uint8Array(result);
  if (Array.isArray(result)) return Uint8Array.from(result as number[]);
  throw new Error("The page picture could not be made.");
}

/** Full path of a file in the book's library (for reading a saved receipt again). */
export function libraryFilePath(relativePath: string): Promise<string> {
  return invoke<string>("bills_library_file_path", { relativePath });
}

/** Whether `ranges` keep the scan whole (nothing to split). */
export function keepsScanWhole(scan: ReceiptScan, ranges: readonly ReceiptPageRange[]): boolean {
  return (
    ranges.length === 1 &&
    ranges[0].region === undefined &&
    ranges[0].first === 1 &&
    ranges[0].last === scan.pageCount
  );
}

/**
 * Save each part of a scan as its own receipt: a page range is copied into a new PDF, an area
 * of a page (several receipts scanned on one page) becomes a new PDF of just that area (for a
 * photo, an image of that area in the photo's format), and one range covering every page
 * saves the original file whole. The scan itself is
 * never changed. The parts must cover every page exactly once (see `coversEveryPage`).
 */
export async function addReceiptScanParts(
  repos: ReceiptRepos,
  scan: ReceiptScan,
  ranges: readonly ReceiptPageRange[],
  business: { id: number; name: string } | null,
): Promise<AddReceiptResult[]> {
  // Stable sort: the areas of one page keep their order.
  const sorted = [...ranges].sort((a, b) => a.first - b.first);
  if (!coversEveryPage(scan.pageCount, sorted)) {
    throw new Error(`Every page of ${scan.name} must belong to exactly one receipt.`);
  }
  const results: AddReceiptResult[] = [];
  let areaPage = 0;
  let areaNo = 0;
  for (const range of sorted) {
    if (range.region !== undefined) {
      areaNo = range.first === areaPage ? areaNo + 1 : 1;
      areaPage = range.first;
    }
    const whole = range.region === undefined && range.first === 1 && range.last === scan.pageCount;
    const pageCount = range.last - range.first + 1;
    const text = receiptRangeText(scan.pages, range);
    const read =
      range.region !== undefined
        ? text.trim() === ""
          ? 0
          : 1
        : scan.pages.filter((p) => p.page_no >= range.first && p.page_no <= range.last).length;
    const unread = pageCount - read;
    let source: { path: string } | { base64: string };
    if (whole) source = { path: scan.path };
    else if (range.region !== undefined && scan.kind === "image") {
      source = {
        base64: await invoke<string>("image_extract_region", {
          path: scan.path,
          region: range.region,
        }),
      };
    } else if (range.region !== undefined) {
      source = {
        base64: await invoke<string>("pdf_extract_page_region", {
          path: scan.path,
          pageIndex: range.first - 1,
          region: range.region,
        }),
      };
    } else {
      source = {
        base64: await invoke<string>("pdf_extract_page_range", {
          path: scan.path,
          firstPage: range.first - 1,
          lastPage: range.last - 1,
        }),
      };
    }
    results.push(
      await saveReceipt(
        repos,
        {
          source,
          originalName: whole
            ? scan.name
            : receiptPartName(scan.name, range, range.region ? areaNo : undefined),
          ext: scan.kind === "image" ? extOf(scan.path) : "pdf",
          text,
          pageCount,
          pagesUnread: unread,
          problem: whole
            ? scan.problem
            : unread === 0
              ? undefined
              : range.region !== undefined
                ? "No text was read in this part of the page."
                : `${unread} page(s) could not be read.`,
        },
        business,
        null,
      ),
    );
  }
  const last = results[results.length - 1];
  last.warning = await rewriteIndexWarning(repos, last.warning);
  return results;
}

/**
 * Split a saved receipt into the receipts `ranges` mark: each part is saved like a new receipt
 * (same business), then the original record is removed. Its file stays in the book folder, as
 * when a receipt is deleted. A linked receipt is refused (unlink it first); ranges that keep
 * the file whole change nothing.
 */
export async function splitSavedReceipt(
  repos: ReceiptRepos,
  receipt: Pick<Receipt, "id" | "transaction_id"> & {
    business_id: number | null;
    business_name: string | null;
  },
  scan: ReceiptScan,
  ranges: readonly ReceiptPageRange[],
): Promise<AddReceiptResult[]> {
  if (receipt.transaction_id !== null) {
    throw new Error("Unlink the receipt from its transaction before splitting it.");
  }
  if (keepsScanWhole(scan, ranges)) return [];
  const business =
    receipt.business_id === null
      ? null
      : { id: receipt.business_id, name: receipt.business_name ?? "Business" };
  const results = await addReceiptScanParts(repos, scan, ranges, business);
  if (!results.some((r) => r.receipt.id === receipt.id)) {
    await repos.receipts.delete(receipt.id);
    const last = results[results.length - 1];
    last.warning = await rewriteIndexWarning(repos, last.warning);
  }
  return results;
}

/**
 * Rename (and if needed move) a saved receipt's file to match its details: its date, the
 * payee (else merchant) and its business and year folder. Nothing moves when the name is
 * already right. Returns the receipt as stored afterwards (the caller rewrites the index).
 */
export async function renameReceiptFile(
  repos: Pick<Repositories, "receipts">,
  id: number,
): Promise<{ receipt: ReceiptRow; renamed: boolean }> {
  const row = await repos.receipts.get(id);
  if (row === null) throw new Error(`Receipt ${id} no longer exists.`);
  const { folder, targetName } = receiptFileTarget(row);
  const result = await renameLibraryFile({
    relativePath: row.archived_path,
    area: "receipts",
    folder,
    targetName,
  });
  if (!result.renamed || result.relativePath === row.archived_path) {
    return { receipt: row, renamed: false };
  }
  const updated = await repos.receipts.setArchivedPath(id, result.relativePath);
  return { receipt: updated ?? row, renamed: true };
}
