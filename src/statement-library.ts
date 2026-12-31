/**
 * Statement library actions outside core (file system, Tauri and local Ollama). No SQL here;
 * it lives in `repos.statementLibrary`.
 */
import { invoke } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  StatementLibraryError,
  chunkPageText,
  guessStatementMonth,
  isStatementLibraryFile,
  statementArchiveFileName,
} from "./core";
import type {
  MonthGuess,
  PdfTextDocument,
  Repositories,
  StatementChunkInput,
  StatementFile,
} from "./core";
import { readDocumentPages } from "./bill-library";
import { archiveImportFile } from "./import-archive";
import { createOllamaEmbedPort } from "./llm-bridge";
import { tauriPdfPort } from "./pdf-file";
import { readStatementFile } from "./statement-file";

const GUESS_PAGES = 2;
const TEXT_EXTENSIONS = /\.(ofx|qfx|csv|txt)$/i;
const EMBED_CHUNK_BATCH = 16;

function baseName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

function messageOf(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (
    typeof e === "object" &&
    e !== null &&
    typeof (e as { message?: unknown }).message === "string"
  ) {
    return (e as { message: string }).message;
  }
  return String(e);
}

/**
 * Copies `sourcePath` into the book's statement archive and records it for the account
 * (deduplicated by account and sha256). Files that are not library types are refused before
 * any copy.
 */
export async function storeStatementFile(args: {
  repos: Repositories;
  sourcePath: string;
  accountId: number;
  accountLabel: string;
  month: string | null;
  endingBalanceCents: number | null;
}): Promise<{ file: StatementFile; deduplicated: boolean }> {
  const { repos, sourcePath, accountId, accountLabel, month, endingBalanceCents } = args;
  const originalName = baseName(sourcePath);
  if (!isStatementLibraryFile(originalName)) {
    throw new StatementLibraryError(`"${originalName}" is not a statement file type`);
  }
  const year = month !== null ? Number(month.slice(0, 4)) : new Date().getFullYear();
  const archived = await archiveImportFile({
    sourcePath,
    accountLabel,
    year,
    ...(month !== null
      ? { targetName: statementArchiveFileName(accountLabel, `${month}-01`, originalName) }
      : {}),
  });
  return repos.statementLibrary.add({
    accountId,
    periodMonth: month,
    archivedPath: archived.archivedPath,
    sha256: archived.sha256,
    originalName,
    source: "upload",
    endingBalanceCents,
  });
}

function pageText(page: PdfTextDocument["pages"][number]): string {
  return [...page.runs]
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map((r) => r.text.trim())
    .filter((t) => t !== "")
    .join(" ");
}

/** Guesses the statement month of a file on disk from its text and name. */
export async function guessMonthForFile(path: string): Promise<MonthGuess> {
  const name = baseName(path);
  let texts: string[] = [];
  if (/\.pdf$/i.test(name)) {
    try {
      const doc = await invoke<PdfTextDocument>("pdf_extract_text", { path });
      texts = doc.pages.slice(0, GUESS_PAGES).map(pageText);
    } catch {
      texts = [];
    }
  }
  return guessStatementMonth(texts, name);
}

/** Records the archived file of a committed import in the library (idempotent). */
export async function registerImportedStatement(args: {
  repos: Repositories;
  importId: number;
  accountId: number;
  archivedPath: string;
  sha256: string;
  periodEnd: string | null;
}): Promise<void> {
  const month =
    args.periodEnd !== null ? (/^(\d{4}-\d{2})/.exec(args.periodEnd)?.[1] ?? null) : null;
  await args.repos.statementLibrary.add({
    accountId: args.accountId,
    periodMonth: month,
    archivedPath: args.archivedPath,
    sha256: args.sha256,
    originalName: baseName(args.archivedPath),
    source: "import",
    importId: args.importId,
  });
}

interface ExtractedText {
  pages: { page: number; text: string }[];
  pageCount: number | null;
  /** Set when pages were left unread; recorded as `index_error` after the chunks are stored. */
  note: string | null;
}

async function extractText(path: string): Promise<ExtractedText> {
  if (TEXT_EXTENSIONS.test(path)) {
    const bytes = await readStatementFile(path);
    const text = new TextDecoder("utf-8").decode(bytes);
    return { pages: [{ page: 1, text }], pageCount: 1, note: null };
  }
  const doc = await readDocumentPages(path);
  if (doc.error !== undefined) throw new StatementLibraryError(`text not read: ${doc.error}`);
  let note: string | null = null;
  if (doc.pagesUnread > 0) {
    const ocrInstalled = await tauriPdfPort
      .ocrStatus()
      .then((status) => status.installed === true)
      .catch(() => false);
    note = ocrInstalled
      ? `${doc.pagesUnread} page(s) had no readable text`
      : "scanned pages need OCR models";
  }
  return {
    pages: doc.pages.map((p) => ({ page: p.page_no, text: p.text })),
    pageCount: doc.pageCount,
    note,
  };
}

/** Extracts, chunks and embeds one stored file with the local model, then stores the chunks. */
export async function indexStatementFile(args: {
  repos: Repositories;
  fileId: number;
  model: string;
  baseUrl: string;
  onProgress?: (p: { page: number; pages: number }) => void;
}): Promise<void> {
  const { repos, fileId, model, baseUrl, onProgress } = args;
  try {
    const file = await repos.statementLibrary.get(fileId);
    if (file === null) throw new StatementLibraryError(`statement file ${fileId} not found`);
    const extracted = await extractText(file.archivedPath);
    const chunks = chunkPageText(extracted.pages.filter((p) => p.text.trim() !== ""));
    if (chunks.length === 0) {
      throw new StatementLibraryError(extracted.note ?? "no text found to index");
    }
    const port = createOllamaEmbedPort(baseUrl);
    const total = extracted.pageCount ?? extracted.pages.length;
    const inputs: StatementChunkInput[] = [];
    for (let i = 0; i < chunks.length; i += EMBED_CHUNK_BATCH) {
      const batch = chunks.slice(i, i + EMBED_CHUNK_BATCH);
      const vectors = await port.embed(
        model,
        batch.map((c) => c.text),
      );
      if (vectors.length !== batch.length) {
        throw new StatementLibraryError("embedding count did not match the chunks");
      }
      batch.forEach((c, j) => inputs.push({ ...c, embedding: Float32Array.from(vectors[j]) }));
      onProgress?.({ page: batch[batch.length - 1].page, pages: total });
    }
    await repos.statementLibrary.replaceChunks(fileId, model, inputs, extracted.pageCount);
    if (extracted.note !== null) await repos.statementLibrary.setIndexError(fileId, extracted.note);
  } catch (e) {
    const message = messageOf(e);
    try {
      await repos.statementLibrary.setIndexError(fileId, message);
    } catch {
      // the original failure is the one to report
    }
    if (e instanceof StatementLibraryError) throw e;
    throw new StatementLibraryError(message);
  }
}

/** Indexes every file that has no index for `model`; a failing file is counted and recorded. */
export async function indexPendingStatements(args: {
  repos: Repositories;
  model: string;
  baseUrl: string;
  onProgress?: (p: { done: number; total: number }) => void;
}): Promise<{ indexed: number; failed: number }> {
  const pending = await args.repos.statementLibrary.needingIndex(args.model);
  let indexed = 0;
  let failed = 0;
  for (const file of pending) {
    try {
      await indexStatementFile({
        repos: args.repos,
        fileId: file.id,
        model: args.model,
        baseUrl: args.baseUrl,
      });
      indexed += 1;
    } catch {
      failed += 1;
    }
    args.onProgress?.({ done: indexed + failed, total: pending.length });
  }
  return { indexed, failed };
}

/** Adds library rows for archived imports that have none. */
export function backfillImportedStatements(
  repos: Repositories,
): Promise<{ added: number; skipped: number }> {
  return repos.statementLibrary.backfillFromImports();
}

/** Shows a stored file in the system file manager. */
export async function revealStatementFile(path: string): Promise<void> {
  await revealItemInDir(path);
}
