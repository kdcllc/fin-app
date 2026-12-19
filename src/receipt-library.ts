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
  receiptFolder,
  type PdfTextPage,
  type Receipt,
  type Repositories,
} from "./core";
import { archiveFile, readDocumentPages, writeIndex } from "./bill-library";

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
  const businessId = business?.id ?? null;
  const name = path.split(/[\\/]/).pop() ?? path;
  const read = await readReceiptText(path);
  const fields = extractReceiptFields(read.text);
  let payeeId: number | null = null;
  if (fields.merchant !== null) {
    const { payees, aliasByKey } = await loadPayeeMatchContext(repos as Repositories, [
      fields.merchant,
    ]);
    payeeId = matchPayee(fields.merchant, payees, aliasByKey).payee_id;
  }
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  const archive = await archiveFile({
    source: { path },
    area: "receipts",
    folder: receiptFolder(business?.name ?? null, fields.date),
    targetName: receiptFileName(fields.date, fields.merchant, ext),
  });
  const { receipt, added } = await repos.receipts.insert({
    business_id: businessId,
    payee_id: payeeId,
    merchant: fields.merchant,
    receipt_date: fields.date,
    total_cents: fields.totalCents,
    transaction_id: transactionId,
    archived_path: archive.relativePath,
    sha256: archive.sha256,
    original_name: name,
    text: read.text,
    page_count: read.pageCount,
    pages_unread: read.pagesUnread,
  });
  let warning = read.problem;
  if (!added) warning = "This file is already in the receipt library.";
  else if (transactionId !== null && receipt.transaction_id !== transactionId) {
    await repos.receipts.setTransaction(receipt.id, transactionId);
  }
  try {
    await rewriteReceiptsIndex(repos);
  } catch (e) {
    warning = [warning, `receipts/index.csv could not be updated: ${messageOf(e)}`]
      .filter(Boolean)
      .join(" ");
  }
  return { receipt, added, warning };
}
