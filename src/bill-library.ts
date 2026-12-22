/**
 * Bill and insurance library: typed wrappers over the `bills_*` Rust commands and the
 * pipelines built on them (store a file, backfill scan, unindexed-file scan, index rewrite).
 * No SQL here; all database access goes through the core repositories.
 */
import { invoke } from "@tauri-apps/api/core";
import {
  BILLS_COMMANDS,
  buildBillsIndexCsv,
  buildInsuranceIndexCsv,
  canonicalBillName,
  canonicalInsuranceName,
  chooseBillForDocument,
  classifySourceFile,
  insuranceFolder,
} from "./core";
import type {
  Bill,
  BillArchiveRequest,
  BillArchiveResult,
  BillRenameRequest,
  BillRenameResult,
  BillDocument,
  BillDocumentKind,
  BillDocumentTarget,
  BillDocumentSource,
  BillFieldsUpdate,
  DocumentPageText,
  InsuranceDocument,
  InsuranceDocumentKind,
  LibraryScanEntry,
  PdfTextDocument,
  PdfTextPage,
  PdfTextRun,
  Repositories,
  SourceClassification,
  SourceScanEntry,
} from "./core";

/** Pages OCR'd per document; the rest are reported as unread. */
export const MAX_OCR_PAGES = 40;
const OCR_DPI = 200;

export type LibraryArea = "bills" | "insurance" | "receipts";

export type LibraryRepos = Pick<Repositories, "bills" | "insurance" | "payees" | "withTransaction">;

export class BillLibraryError extends Error {
  constructor(
    message: string,
    readonly stage: "archive" | "record",
  ) {
    super(message);
    this.name = "BillLibraryError";
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ---------------------------------------------------------------------------
// Command wrappers

export interface WriteIndexArgs {
  area: LibraryArea;
  csvText: string;
}

export function archiveFile(request: BillArchiveRequest): Promise<BillArchiveResult> {
  return invoke<BillArchiveResult>(BILLS_COMMANDS.archiveFile, { request });
}

/** Move a library file to a new name and folder in its area (never overwrites). */
export function renameLibraryFile(request: BillRenameRequest): Promise<BillRenameResult> {
  return invoke<BillRenameResult>(BILLS_COMMANDS.renameFile, { request });
}

export function scanSource(root: string): Promise<SourceScanEntry[]> {
  return invoke<SourceScanEntry[]>(BILLS_COMMANDS.scanSource, { root });
}

export function scanLibrary(): Promise<LibraryFileEntry[]> {
  return invoke<LibraryFileEntry[]>(BILLS_COMMANDS.scanLibrary);
}

export async function writeIndex(args: WriteIndexArgs): Promise<void> {
  await invoke<void>(BILLS_COMMANDS.writeIndex, { area: args.area, csvText: args.csvText });
}

/** Open a library file with the OS default app (allowlisted document types only). */
export async function openLibraryFile(relativePath: string): Promise<void> {
  await invoke<void>(BILLS_COMMANDS.openFile, { relativePath });
}

/** Show a library file in the OS file manager. */
export async function revealLibraryFile(relativePath: string): Promise<void> {
  await invoke<void>(BILLS_COMMANDS.revealFile, { relativePath });
}

// ---------------------------------------------------------------------------
// Page text

export interface DocumentPages {
  pages: DocumentPageText[];
  pageCount: number | null;
  /** Pages whose text could not be read (no text after OCR, OCR unavailable, past the cap). */
  pagesUnread: number;
  /** Set when the PDF text could not be extracted at all ("text not read": pagesUnread is 1, pageCount null). */
  error?: string;
}

function runsText(page: PdfTextPage): string {
  const runs = [...page.runs].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: string[] = [];
  let lastY: number | null = null;
  let line: string[] = [];
  for (const run of runs) {
    const text = run.text.trim();
    if (text === "") continue;
    if (lastY !== null && Math.abs(run.y - lastY) > Math.max(run.font_size, 1) / 2) {
      lines.push(line.join(" "));
      line = [];
    }
    line.push(text);
    lastY = run.y;
  }
  if (line.length > 0) lines.push(line.join(" "));
  return lines.join("\n");
}

/** A read page with where its text sits: points from the top-left of the page as shown. */
export interface DocumentPageLayout extends DocumentPageText {
  width: number;
  height: number;
  runs: PdfTextRun[];
}

export interface DocumentLayout extends Omit<DocumentPages, "pages"> {
  pages: DocumentPageLayout[];
}

/** Text of each page of a PDF (OCR for empty pages, capped); other file types have no pages. */
export async function readDocumentPages(absolutePath: string): Promise<DocumentPages> {
  const layout = await readDocumentLayout(absolutePath);
  return { ...layout, pages: layout.pages.map((p) => ({ page_no: p.page_no, text: p.text })) };
}

/** `readDocumentPages` keeping each page's text runs and size (to read part of a page). */
export async function readDocumentLayout(absolutePath: string): Promise<DocumentLayout> {
  if (!/\.pdf$/i.test(absolutePath)) return { pages: [], pageCount: null, pagesUnread: 0 };
  let doc: PdfTextDocument;
  try {
    doc = await invoke<PdfTextDocument>("pdf_extract_text", { path: absolutePath });
  } catch (e) {
    // Text not read: pagesUnread 1 with a null page count is stored so the document never
    // looks fully read (UI shows `pages_unread > 0 && page_count == null` as "Text not read").
    return { pages: [], pageCount: null, pagesUnread: 1, error: messageOf(e) };
  }
  const pages: DocumentPageLayout[] = [];
  let unread = 0;
  let ocrUsed = 0;
  let ocrAvailable = true;
  const laidOut = (page_no: number, page: PdfTextPage, text: string): DocumentPageLayout => ({
    page_no,
    text,
    width: page.width,
    height: page.height,
    runs: page.runs,
  });
  for (let i = 0; i < doc.pages.length; i += 1) {
    const text = runsText(doc.pages[i]);
    if (text.trim() !== "") {
      pages.push(laidOut(i + 1, doc.pages[i], text));
      continue;
    }
    if (!ocrAvailable || ocrUsed >= MAX_OCR_PAGES) {
      unread += 1;
      continue;
    }
    ocrUsed += 1;
    try {
      const ocr = await invoke<PdfTextPage>("ocr_pdf_page", {
        path: absolutePath,
        pageIndex: i,
        dpi: OCR_DPI,
      });
      const ocrText = runsText(ocr);
      if (ocrText.trim() === "") unread += 1;
      else pages.push(laidOut(i + 1, ocr, ocrText));
    } catch {
      ocrAvailable = false;
      unread += 1;
    }
  }
  return { pages, pageCount: doc.page_count, pagesUnread: unread };
}

// ---------------------------------------------------------------------------
// Index files

/** Rewrite `bills/index.csv` from the database. */
export async function rewriteBillsIndex(repos: Pick<Repositories, "bills">): Promise<void> {
  const rows = await repos.bills.indexRows();
  await writeIndex({ area: "bills", csvText: buildBillsIndexCsv(rows) });
}

/** Rewrite `insurance/index.csv` from the database. */
export async function rewriteInsuranceIndex(repos: Pick<Repositories, "insurance">): Promise<void> {
  const rows = await repos.insurance.indexRows();
  await writeIndex({ area: "insurance", csvText: buildInsuranceIndexCsv(rows) });
}

/** Rewrite both index files; for callers that edit or delete documents. */
export interface RemovedDocument {
  /** The file was deleted from the book folder. */
  fileDeleted: boolean;
  /** Why the file stayed, when it did (still used by another document, or could not be deleted). */
  fileNote?: string;
  /** The index files could not be rewritten. */
  indexWarning?: string;
}

/**
 * Remove a bill or insurance document, then delete its file from the book folder unless
 * another document still uses the same file. The record goes first: when the file cannot be
 * deleted, the note says so and the file stays. Rewrites the index files.
 */
export async function removeLibraryDocument(
  repos: Pick<Repositories, "bills" | "insurance">,
  owner: "bill" | "insurance",
  doc: { id: number; archived_path: string },
): Promise<RemovedDocument> {
  const removed =
    owner === "bill"
      ? await repos.bills.removeDocument(doc.id)
      : await repos.insurance.removeDocument(doc.id);
  if (!removed) throw new Error("That document no longer exists.");
  const out: RemovedDocument = { fileDeleted: false };
  if ((await repos.bills.documentsAtPath(doc.archived_path)) > 0) {
    out.fileNote = "The file stays: another document uses the same file.";
  } else {
    try {
      out.fileDeleted = await invoke<boolean>(BILLS_COMMANDS.deleteFile, {
        relativePath: doc.archived_path,
      });
      if (!out.fileDeleted) out.fileNote = "The file was already gone.";
    } catch (e) {
      out.fileNote = `The file could not be deleted and stays at ${doc.archived_path}: ${messageOf(e)}`;
    }
  }
  try {
    await rewriteIndexes(repos);
  } catch (e) {
    out.indexWarning = `The index files could not be updated: ${messageOf(e)}`;
  }
  return out;
}

export async function rewriteIndexes(
  repos: Pick<Repositories, "bills" | "insurance">,
): Promise<void> {
  await rewriteBillsIndex(repos);
  await rewriteInsuranceIndex(repos);
}

// ---------------------------------------------------------------------------
// Store

export type StoredFileInput = { path: string } | { base64: string; name: string };

function fileParts(file: StoredFileInput): { source: BillArchiveRequest["source"]; name: string } {
  if ("path" in file) {
    const name = file.path.split(/[\\/]/).pop() ?? file.path;
    return { source: { path: file.path }, name };
  }
  return { source: { base64: file.base64 }, name: file.name };
}

function extOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1) : "";
}

export interface StoreBillInput {
  payeeId: number;
  /** `YYYY-MM`. */
  period: string;
  kind: BillDocumentKind;
  source: BillDocumentSource;
  file: StoredFileInput;
  fields?: BillFieldsUpdate;
  /** Amount and date of the file itself (a payment confirmation), saved on the document row. */
  documentFields?: { amountCents: number | null; docDate: string | null };
  /** The bill to attach a payment/other file to (a statement never uses it to overwrite). */
  billId?: number | null;
  /** Start a separate bill for this file even though the month already has one. */
  newBill?: boolean;
}

export interface StoreBillResult {
  bill: Bill;
  document: BillDocument;
  added: boolean;
  archive: BillArchiveResult;
  /** A new bill was made although the payee already had a bill this month. */
  addedSecondBill: boolean;
  /** How many bills the payee has for the month after this file. */
  monthBillCount: number;
  /** Pages with no readable text, or a text-extraction problem; shown to the user. */
  pagesUnread: number;
  /** Non-fatal problem (index.csv could not be written, text could not be read). */
  warning?: string;
}

async function archiveOrThrow(request: BillArchiveRequest): Promise<BillArchiveResult> {
  try {
    return await archiveFile(request);
  } catch (e) {
    throw new BillLibraryError(messageOf(e), "archive");
  }
}

function joinWarnings(...parts: Array<string | undefined>): string | undefined {
  const text = parts.filter((p): p is string => p !== undefined).join(" ");
  return text === "" ? undefined : text;
}

/** Choose (or create) the bill a file belongs to; see `chooseBillForDocument`. */
async function pickBill(
  tx: Pick<Repositories, "bills">,
  payeeId: number,
  period: string,
  doc: BillDocumentTarget,
): Promise<{ bill: Bill; created: boolean; count: number }> {
  const entries = await tx.bills.listBillsForMonth(payeeId, period);
  const choice = chooseBillForDocument(entries, doc);
  if (choice.billId === null) {
    const bill = await tx.bills.createBill(payeeId, period);
    return { bill, created: true, count: entries.length + 1 };
  }
  const found = entries.find((e) => e.bill.id === choice.billId);
  if (found === undefined) throw new Error("bill-library: chosen bill missing");
  return { bill: found.bill, created: false, count: entries.length };
}

/** Archive a bill file, read its text, record bill + document + pages, rewrite bills/index.csv. */
export async function storeBillDocument(
  repos: LibraryRepos,
  input: StoreBillInput,
): Promise<StoreBillResult> {
  const payee = await repos.payees.get(input.payeeId);
  if (payee === null) throw new BillLibraryError("That payee no longer exists.", "record");
  const m = /^(\d{4})-(\d{2})$/.exec(input.period);
  if (m === null) throw new BillLibraryError("Bill period must look like 2026-03.", "record");
  const { source, name } = fileParts(input.file);
  const archive = await archiveOrThrow({
    source,
    area: "bills",
    folder: [payee.name, m[1]],
    targetName: canonicalBillName(Number(m[2]), Number(m[1]), input.kind, extOf(name)),
  });
  const text = await readDocumentPages(archive.absolutePath);
  let recorded: {
    bill: Bill;
    document: BillDocument;
    added: boolean;
    addedSecondBill: boolean;
    monthBillCount: number;
  };
  try {
    recorded = await repos.withTransaction(async (tx) => {
      const { bill, created, count } = await pickBill(tx, input.payeeId, input.period, {
        kind: input.kind,
        statementDate: input.fields?.statement_date ?? null,
        amountCents: input.documentFields?.amountCents ?? null,
        billId: input.billId ?? null,
        sha256: archive.sha256,
        newBill: input.newBill === true,
      });
      const { document, added } = await tx.bills.addDocument(bill.id, {
        kind: input.kind,
        archived_path: archive.relativePath,
        sha256: archive.sha256,
        original_name: name,
        source: input.source,
        amount_cents: input.documentFields?.amountCents ?? null,
        doc_date: input.documentFields?.docDate ?? null,
        page_count: text.pageCount,
        pages_unread: text.pagesUnread,
        pages: text.pages,
      });
      const saved =
        input.fields === undefined ? bill : await tx.bills.updateFields(bill.id, input.fields);
      return {
        bill: saved ?? bill,
        document,
        added,
        addedSecondBill: created && count > 1,
        monthBillCount: count,
      };
    });
  } catch (e) {
    throw new BillLibraryError(
      `The file was copied to ${archive.relativePath} but could not be recorded: ${messageOf(e)}`,
      "record",
    );
  }
  let indexWarning: string | undefined;
  try {
    await rewriteBillsIndex(repos);
  } catch (e) {
    indexWarning = `The bill was saved but bills/index.csv could not be updated: ${messageOf(e)}`;
  }
  const textWarning =
    text.error === undefined ? undefined : `The text of the PDF could not be read: ${text.error}`;
  return {
    ...recorded,
    archive,
    pagesUnread: text.pagesUnread,
    warning: joinWarnings(textWarning, indexWarning),
  };
}

export interface StoreInsuranceInput {
  policyId: number;
  kind: InsuranceDocumentKind;
  source: "upload" | "sync";
  file: StoredFileInput;
}

export interface StoreInsuranceResult {
  document: InsuranceDocument;
  added: boolean;
  archive: BillArchiveResult;
  pagesUnread: number;
  warning?: string;
}

/** Archive an insurance document under `insurance/<insurer>/<policy term>/` and record it. */
export async function storeInsuranceDocument(
  repos: LibraryRepos,
  input: StoreInsuranceInput,
): Promise<StoreInsuranceResult> {
  const policy = await repos.insurance.getPolicy(input.policyId);
  if (policy === null) throw new BillLibraryError("That policy no longer exists.", "record");
  const { source, name } = fileParts(input.file);
  const archive = await archiveOrThrow({
    source,
    area: "insurance",
    folder: insuranceFolder(policy.insurer, policy.label, policy.term_start, policy.term_end),
    targetName: canonicalInsuranceName(input.kind, extOf(name)),
  });
  const text = await readDocumentPages(archive.absolutePath);
  let recorded: { document: InsuranceDocument; added: boolean };
  try {
    recorded = await repos.withTransaction((tx) =>
      tx.insurance.addDocument(input.policyId, {
        kind: input.kind,
        archived_path: archive.relativePath,
        sha256: archive.sha256,
        original_name: name,
        source: input.source,
        page_count: text.pageCount,
        pages_unread: text.pagesUnread,
        pages: text.pages,
      }),
    );
  } catch (e) {
    throw new BillLibraryError(
      `The file was copied to ${archive.relativePath} but could not be recorded: ${messageOf(e)}`,
      "record",
    );
  }
  let indexWarning: string | undefined;
  try {
    await rewriteInsuranceIndex(repos);
  } catch (e) {
    indexWarning = `The document was saved but insurance/index.csv could not be updated: ${messageOf(e)}`;
  }
  const textWarning =
    text.error === undefined ? undefined : `The text of the PDF could not be read: ${text.error}`;
  return {
    ...recorded,
    archive,
    pagesUnread: text.pagesUnread,
    warning: joinWarnings(textWarning, indexWarning),
  };
}

// ---------------------------------------------------------------------------
// Scans

export interface RecognisedSource {
  entry: SourceScanEntry;
  classification: Extract<SourceClassification, { status: "recognised" }>;
}
export interface UnrecognisedSource {
  entry: SourceScanEntry;
  classification: Extract<SourceClassification, { status: "unrecognised" }>;
}

export interface BackfillScan {
  recognised: RecognisedSource[];
  unrecognised: UnrecognisedSource[];
  /** Symlinks, unreadable, too deep and system files: never imported, always listed. */
  skipped: SourceScanEntry[];
}

/** Scan a backfill folder and classify every entry; `recognised + unrecognised + skipped` = all entries. */
export async function scanBackfillSource(root: string): Promise<BackfillScan> {
  const entries = await scanSource(root);
  const out: BackfillScan = { recognised: [], unrecognised: [], skipped: [] };
  for (const entry of entries) {
    if (entry.skippedReason !== undefined) {
      out.skipped.push(entry);
      continue;
    }
    const classification = classifySourceFile(entry.relativeSegments);
    if (classification.status === "recognised") out.recognised.push({ entry, classification });
    else out.unrecognised.push({ entry, classification });
  }
  return out;
}

/** A library scan entry as the Rust command returns it: the core type plus the absolute path. */
export type LibraryFileEntry = LibraryScanEntry & { absolutePath: string };

export interface UnindexedLibraryFile extends LibraryFileEntry {
  /** Bill files named like `MM-YYYY-<kind>.ext`; null for insurance files and other names. */
  classification: SourceClassification | null;
}

/** Library files on disk that no document row points at. */
export async function findUnindexedLibraryFiles(
  repos: Pick<Repositories, "bills" | "insurance">,
): Promise<UnindexedLibraryFile[]> {
  const [files, billPaths, insurancePaths] = await Promise.all([
    scanLibrary(),
    repos.bills.listIndexedPaths(),
    repos.insurance.listIndexedPaths(),
  ]);
  const indexed = new Set([...billPaths, ...insurancePaths]);
  return (
    files
      // Receipts have their own page and index; only bill and insurance files are listed here.
      .filter((f) => f.area !== "receipts" && !indexed.has(f.relativePath))
      .map((f) => ({
        ...f,
        classification:
          f.area === "bills" ? classifySourceFile(f.relativePath.split("/").slice(1)) : null,
      }))
  );
}

// ---------------------------------------------------------------------------
// Index a file already in the library (no copy)

export interface IndexedInPlaceResult {
  added: boolean;
  pagesUnread: number;
  /** Non-fatal problem (text could not be read, index.csv could not be written). */
  warning?: string;
}

function baseNameOf(path: string): string {
  return path.split("/").pop() ?? path;
}

/** Record a bill file that is already in the bills folder, read its text, rewrite bills/index.csv. */
export async function indexLibraryBillFile(
  repos: LibraryRepos,
  entry: LibraryFileEntry,
  target: {
    payeeId: number;
    period: string;
    kind: BillDocumentKind;
    /** Statement date when the file's date is known (joins the bill with that date). */
    statementDate?: string | null;
    billId?: number | null;
  },
): Promise<IndexedInPlaceResult> {
  const text = await readDocumentPages(entry.absolutePath);
  const { added } = await repos.withTransaction(async (tx) => {
    const { bill } = await pickBill(tx, target.payeeId, target.period, {
      kind: target.kind,
      statementDate: target.statementDate ?? null,
      billId: target.billId ?? null,
      sha256: entry.sha256,
    });
    return tx.bills.addDocument(bill.id, {
      kind: target.kind,
      archived_path: entry.relativePath,
      sha256: entry.sha256,
      original_name: baseNameOf(entry.relativePath),
      source: "sync",
      page_count: text.pageCount,
      pages_unread: text.pagesUnread,
      pages: text.pages,
    });
  });
  let indexWarning: string | undefined;
  try {
    await rewriteBillsIndex(repos);
  } catch (e) {
    indexWarning = `bills/index.csv could not be updated: ${messageOf(e)}`;
  }
  const textWarning =
    text.error === undefined ? undefined : `The text of the PDF could not be read: ${text.error}`;
  return { added, pagesUnread: text.pagesUnread, warning: joinWarnings(textWarning, indexWarning) };
}

/** Record an insurance file that is already in the insurance folder, read its text, rewrite insurance/index.csv. */
export async function indexLibraryInsuranceFile(
  repos: LibraryRepos,
  entry: LibraryFileEntry,
  target: { policyId: number; kind: InsuranceDocumentKind },
): Promise<IndexedInPlaceResult> {
  const text = await readDocumentPages(entry.absolutePath);
  const { added } = await repos.withTransaction((tx) =>
    tx.insurance.addDocument(target.policyId, {
      kind: target.kind,
      archived_path: entry.relativePath,
      sha256: entry.sha256,
      original_name: baseNameOf(entry.relativePath),
      source: "sync",
      page_count: text.pageCount,
      pages_unread: text.pagesUnread,
      pages: text.pages,
    }),
  );
  let indexWarning: string | undefined;
  try {
    await rewriteInsuranceIndex(repos);
  } catch (e) {
    indexWarning = `insurance/index.csv could not be updated: ${messageOf(e)}`;
  }
  const textWarning =
    text.error === undefined ? undefined : `The text of the PDF could not be read: ${text.error}`;
  return { added, pagesUnread: text.pagesUnread, warning: joinWarnings(textWarning, indexWarning) };
}

/**
 * Move a payment link or a document off a bill onto another bill of the same payee and month,
 * or onto a new bill (`"new"`). Used to separate two payments that landed on one bill.
 * Returns the target bill and a warning when the index files could not be rewritten.
 */
export async function moveToBill(
  repos: Repositories,
  from: Bill,
  target: number | "new",
  items: { transactionIds?: readonly number[]; documentIds?: readonly number[] },
): Promise<{ bill: Bill; warning?: string }> {
  const bill = await repos.withTransaction(async (tx) => {
    const to =
      target === "new"
        ? await tx.bills.createBill(from.payee_id, from.period)
        : await tx.bills.getBill(target);
    if (to === null) throw new Error("That bill no longer exists.");
    await tx.bills.moveItems(from.id, to.id, items);
    return to;
  });
  try {
    await rewriteIndexes(repos);
    return { bill };
  } catch (e) {
    return { bill, warning: `The index files could not be updated: ${messageOf(e)}` };
  }
}

/**
 * Link a payment (a ledger transaction) to a bill of its payee's month, or to a new bill
 * (`"new"`), so each payment of a month can have its own bill and files.
 */
export async function linkPaymentToBill(
  repos: Repositories,
  target: number | "new",
  month: { payeeId: number; period: string },
  payment: { transactionId: number; amountCents: number },
): Promise<{ bill: Bill; warning?: string }> {
  const bill = await repos.withTransaction(async (tx) => {
    const to =
      target === "new"
        ? await tx.bills.createBill(month.payeeId, month.period)
        : await tx.bills.getBill(target);
    if (to === null) throw new Error("That bill no longer exists.");
    if (to.payee_id !== month.payeeId || to.period !== month.period) {
      throw new Error("That bill belongs to another payee or month.");
    }
    await tx.bills.linkPayment(to.id, payment.transactionId, payment.amountCents, "manual");
    return to;
  });
  try {
    await rewriteIndexes(repos);
    return { bill };
  } catch (e) {
    return { bill, warning: `The index files could not be updated: ${messageOf(e)}` };
  }
}

/**
 * Delete a bill: each of its documents first (their files leave the bills folder unless
 * another document uses them), then the bill and its payment links. The payments' ledger
 * transactions are not touched. Notes about files that stayed are returned.
 */
export async function deleteBillWithFiles(
  repos: Repositories,
  billId: number,
): Promise<{ notes: string[] }> {
  const notes: string[] = [];
  for (const doc of await repos.bills.listDocuments(billId)) {
    const result = await removeLibraryDocument(repos, "bill", doc);
    if (result.fileNote) notes.push(`${doc.original_name}: ${result.fileNote}`);
  }
  if (!(await repos.bills.deleteBill(billId))) throw new Error("That bill no longer exists.");
  try {
    await rewriteIndexes(repos);
  } catch (e) {
    notes.push(`The index files could not be updated: ${messageOf(e)}`);
  }
  return { notes };
}
