/**
 * Statement library actions outside core (file system, Tauri and local Ollama). No SQL here;
 * it lives in `repos.statementLibrary`.
 */
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  StatementLibraryError,
  archiveAccountLabel,
  archiveFolderName,
  archiveFolderOf,
  chunkPageText,
  guessMonthFromFileName,
  guessStatementMonth,
  isStatementLibraryFile,
  statementArchiveFileName,
  statementEmbedKey,
  withEmbedPrefix,
} from "./core";
import type {
  MonthGuess,
  PdfTextDocument,
  Repositories,
  StatementChunkInput,
  StatementFile,
} from "./core";
import { readDocumentPages } from "./bill-library";
import { archiveImportFile, listStatementArchiveFiles } from "./import-archive";
import type { ArchivedStatementFile } from "./import-archive";
import { createOllamaEmbedPort } from "./llm-bridge";
import { tauriPdfPort } from "./pdf-file";
import { readStatementFile } from "./statement-file";

const GUESS_PAGES = 2;
const GUESS_OCR_DPI = 200;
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
 * The archive label (folder) for an account: its own name, unless a lower-id account's name
 * sanitizes to the same folder; then the id is added so the two never share files.
 */
export async function archiveLabelFor(
  repos: Repositories,
  accountId: number,
  accountLabel: string,
): Promise<string> {
  const label = archiveAccountLabel(accountLabel);
  const folder = archiveFolderName(label);
  const accounts = await repos.ledger.listAccounts();
  const clash = accounts.some(
    (a) => a.id < accountId && archiveFolderName(archiveAccountLabel(a.name)) === folder,
  );
  return clash ? `${label} (${accountId})` : label;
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
    accountLabel: await archiveLabelFor(repos, accountId, accountLabel),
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

/** Guesses the statement month of a file on disk from its text (OCR for scanned pages) and name. */
export async function guessMonthForFile(path: string): Promise<MonthGuess> {
  return (await guessMonthDetailed(path)).guess;
}

async function guessMonthDetailed(path: string): Promise<{ guess: MonthGuess; read: boolean }> {
  const name = baseName(path);
  let texts: string[] = [];
  let read = true;
  if (/\.pdf$/i.test(name)) {
    try {
      const doc = await tauriPdfPort.extractText(path);
      const pages = doc.pages.slice(0, GUESS_PAGES);
      texts = pages.map(pageText);
      if (texts.some((t) => t === "")) {
        const ocrInstalled = await tauriPdfPort
          .ocrStatus()
          .then((status) => status.installed === true)
          .catch(() => false);
        if (ocrInstalled) {
          for (let i = 0; i < pages.length; i += 1) {
            if (texts[i] !== "") continue;
            try {
              texts[i] = pageText(await tauriPdfPort.ocrPage(path, i, GUESS_OCR_DPI));
            } catch {
              // a page that cannot be read stays empty
            }
          }
        }
      }
    } catch {
      texts = [];
      read = false;
    }
  }
  return { guess: guessStatementMonth(texts, name), read };
}

interface MonthAttempt {
  month: string | null;
  /** False when reading the file failed (worth retrying); true when the guess just found nothing. */
  settled: boolean;
}

/** File-name guess first, then the file's text. */
async function guessMonth(name: string, path: string): Promise<MonthAttempt> {
  const fromName = guessMonthFromFileName(name);
  if (fromName !== null) return { month: fromName, settled: true };
  try {
    const { guess, read } = await guessMonthDetailed(path);
    // A PDF that could not be read (lock, IO error) is worth retrying; only a read that found nothing is settled.
    return { month: guess.month, settled: read };
  } catch {
    return { month: null, settled: false };
  }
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
  const originalName = baseName(args.archivedPath);
  let month =
    args.periodEnd !== null
      ? (/^(\d{4}-(?:0[1-9]|1[0-2]))/.exec(args.periodEnd)?.[1] ?? null)
      : null;
  let failedGuess = false;
  if (month === null) {
    const attempt = await guessMonth(originalName, args.archivedPath);
    month = attempt.month;
    failedGuess = month === null && attempt.settled;
  }
  const { file, deduplicated } = await args.repos.statementLibrary.add({
    accountId: args.accountId,
    periodMonth: month,
    archivedPath: args.archivedPath,
    sha256: args.sha256,
    originalName,
    source: "import",
    importId: args.importId,
  });
  if (failedGuess && !deduplicated) {
    await args.repos.statementLibrary.setMonthGuessFailed(file.id, file.sha256);
  }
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
        batch.map((c) => withEmbedPrefix(model, "document", c.text)),
      );
      if (vectors.length !== batch.length) {
        throw new StatementLibraryError("embedding count did not match the chunks");
      }
      batch.forEach((c, j) => inputs.push({ ...c, embedding: Float32Array.from(vectors[j]) }));
      onProgress?.({ page: batch[batch.length - 1].page, pages: total });
    }
    await repos.statementLibrary.replaceChunks(
      fileId,
      statementEmbedKey(model),
      inputs,
      extracted.pageCount,
    );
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
  const pending = await args.repos.statementLibrary.needingIndex(statementEmbedKey(args.model));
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

export interface SyncResult {
  fromImports: number;
  fromFolder: number;
  monthsFilled: number;
  failed: number;
  /** Folders, files and names the scan could not read or list; never dropped silently. */
  skipped: string[];
}

/** Most files one sync lists across the current folder and its aliases (matches the Rust per-folder cap). */
export const MAX_LISTED_FILES = 5000;

const inFlight = new Map<number, Promise<SyncResult>>();

/** Accepts the folder listing in its current shape or the older bare array. */
function normalizeListing(raw: unknown): { files: ArchivedStatementFile[]; skipped: string[] } {
  if (Array.isArray(raw)) return { files: raw as ArchivedStatementFile[], skipped: [] };
  const r = raw as { files?: ArchivedStatementFile[]; skipped?: string[] } | null;
  return { files: r?.files ?? [], skipped: r?.skipped ?? [] };
}

async function runSync(args: {
  repos: Repositories;
  accountId: number;
  accountLabel: string;
}): Promise<SyncResult> {
  const { repos, accountId, accountLabel } = args;
  const lib = repos.statementLibrary;
  const result: SyncResult = {
    fromImports: 0,
    fromFolder: 0,
    monthsFilled: 0,
    failed: 0,
    skipped: [],
  };
  result.fromImports = (await lib.backfillFromImports(accountId)).added;

  const label = await archiveLabelFor(repos, accountId, accountLabel);
  const ownFolder = archiveFolderName(label);
  // Remember folders this account's files sit in under an older name, so a rename never hides them.
  for (const row of await lib.listByAccount(accountId)) {
    const folder = archiveFolderOf(row.archivedPath);
    if (folder !== null && folder !== ownFolder) await lib.addFolderAlias(accountId, folder);
  }

  // Month fill runs before the listing so a listing failure still leaves it done.
  for (const row of await lib.listByAccount(accountId)) {
    if (row.periodMonth !== null || row.monthGuessFailedHash === row.sha256) continue;
    try {
      const attempt = await guessMonth(row.originalName, row.archivedPath);
      if (attempt.month !== null) {
        await lib.setMonth(row.id, attempt.month);
        result.monthsFilled += 1;
      } else if (attempt.settled) {
        await lib.setMonthGuessFailed(row.id, row.sha256);
      } else {
        result.failed += 1;
      }
    } catch {
      result.failed += 1;
    }
  }

  const folders = [label, ...(await lib.listFolderAliases(accountId))].filter(
    (f, i, all) => all.findIndex((g) => archiveFolderName(g) === archiveFolderName(f)) === i,
  );
  const files: ArchivedStatementFile[] = [];
  for (const folder of folders) {
    const listing = normalizeListing(await listStatementArchiveFiles(folder));
    files.push(...listing.files);
    result.skipped.push(...listing.skipped);
  }
  if (files.length > MAX_LISTED_FILES) {
    result.skipped.push(
      `${files.length - MAX_LISTED_FILES} files beyond the ${MAX_LISTED_FILES}-file limit were not listed`,
    );
    files.length = MAX_LISTED_FILES;
  }
  const all = await lib.listAll();
  const known = new Set(all.filter((f) => f.accountId === accountId).map((f) => f.sha256));
  // A file another account's library already holds (a shared folder) is not this account's.
  const otherPaths = new Set(
    all.filter((f) => f.accountId !== accountId).map((f) => f.archivedPath),
  );
  const dismissed = await lib.listDismissed(accountId);
  const imported = new Set(
    (await repos.statements.listArchivedStatementImports()).map((r) => r.archivedSha256),
  );
  for (const file of files) {
    if (known.has(file.sha256) || dismissed.has(file.sha256) || imported.has(file.sha256)) continue;
    if (otherPaths.has(file.path)) continue;
    known.add(file.sha256);
    try {
      const attempt = await guessMonth(file.name, file.path);
      const { file: stored, deduplicated } = await lib.add({
        accountId,
        periodMonth: attempt.month,
        archivedPath: file.path,
        sha256: file.sha256,
        originalName: file.name,
        source: "upload",
      });
      if (attempt.month === null && attempt.settled && !deduplicated) {
        await lib.setMonthGuessFailed(stored.id, stored.sha256);
      }
      result.fromFolder += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

/**
 * Brings an account's library in line with its import history and archive folder: adds rows for
 * archived imports and for folder files the library lacks (never ones the user removed), and
 * fills unknown months. Never creates, moves or deletes files. One run per account at a time.
 */
export function syncAccountStatements(args: {
  repos: Repositories;
  accountId: number;
  accountLabel: string;
}): Promise<SyncResult> {
  const running = inFlight.get(args.accountId);
  if (running !== undefined) return running;
  const p = runSync(args).finally(() => {
    if (inFlight.get(args.accountId) === p) inFlight.delete(args.accountId);
  });
  inFlight.set(args.accountId, p);
  return p;
}

/** Shows a stored file in the system file manager. */
export async function revealStatementFile(path: string): Promise<void> {
  await revealItemInDir(path);
}
