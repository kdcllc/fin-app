/** Types of the statement library: stored statement files, their text chunks and search hits. */

export type StatementFileSource = "upload" | "import";

/** One stored statement file of an account (`statement_files`). */
export interface StatementFile {
  id: number;
  accountId: number;
  /** Statement month `YYYY-MM`; null when unknown. */
  periodMonth: string | null;
  archivedPath: string;
  sha256: string;
  originalName: string;
  source: StatementFileSource;
  importId: number | null;
  /** Integer cents; null when not recorded. */
  endingBalanceCents: number | null;
  pageCount: number | null;
  indexedModel: string | null;
  indexedAt: string | null;
  indexError: string | null;
  /** sha256 the month guess failed for (never re-guessed for that content); null otherwise. */
  monthGuessFailedHash: string | null;
  createdAt: string;
}

export interface NewStatementFile {
  accountId: number;
  periodMonth?: string | null;
  archivedPath: string;
  sha256: string;
  originalName: string;
  source: StatementFileSource;
  importId?: number | null;
  endingBalanceCents?: number | null;
  pageCount?: number | null;
}

/** Text of one chunk before it is embedded. */
export interface StatementChunkText {
  /** 1-based page number. */
  page: number;
  /** 0-based position of the chunk in its file. */
  ordinal: number;
  text: string;
}

/** A chunk with its vector; the repository encodes `embedding` for storage. */
export interface StatementChunkInput extends StatementChunkText {
  embedding: Float32Array;
}

export interface StoredStatementChunk extends StatementChunkInput {
  id: number;
  fileId: number;
  model: string;
  dims: number;
}

/** A stored chunk with the file and account facts a search hit needs. */
export interface StatementChunkWithFile extends StoredStatementChunk {
  accountId: number;
  accountName: string;
  periodMonth: string | null;
  archivedPath: string;
  originalName: string;
}

/** The statement month guessed from a file's text or name. */
export interface MonthGuess {
  /** `YYYY-MM`, or null when nothing was found. */
  month: string | null;
  basis: "text" | "filename" | "none";
}

export interface StatementMonthCell {
  /** `YYYY-MM`. */
  month: string;
  files: StatementFile[];
}

export interface StatementYearRow {
  year: number;
  /** Exactly 12 cells, January to December. */
  months: StatementMonthCell[];
}

export interface StatementSearchFilter {
  accountId?: number;
  /** Inclusive `YYYY-MM`. */
  fromMonth?: string;
  /** Inclusive `YYYY-MM`. */
  toMonth?: string;
  /** Only chunks embedded under this model key. */
  model?: string;
}

/** A stored chunk that could not be read (for example a corrupt embedding). */
export interface SkippedChunk {
  chunkId: number;
  fileId: number;
  reason: string;
}

/** Chunks read for a search, plus the ones that were skipped and why. */
export interface ChunkReadResult {
  chunks: StatementChunkWithFile[];
  skipped: SkippedChunk[];
}

export interface StatementSearchHit {
  fileId: number;
  accountId: number;
  accountName: string;
  periodMonth: string | null;
  archivedPath: string;
  originalName: string;
  page: number;
  text: string;
  score: number;
}

/** Turns texts into embedding vectors (a local model); one vector per input. */
export interface EmbedPort {
  embed(model: string, inputs: string[]): Promise<number[][]>;
}

/** A chunk with its similarity score. */
export interface RankedChunk<T extends StoredStatementChunk = StoredStatementChunk> {
  chunk: T;
  score: number;
}

export interface StatementLibraryRepo {
  /** Same account and sha256 returns the existing row with `deduplicated` true. */
  add(input: NewStatementFile): Promise<{ file: StatementFile; deduplicated: boolean }>;
  get(id: number): Promise<StatementFile | null>;
  /** By `period_month` (unknown months first), then id. */
  listByAccount(accountId: number): Promise<StatementFile[]>;
  listAll(): Promise<StatementFile[]>;
  /** Rejects a month that is not `YYYY-MM` with a `StatementLibraryError`; a missing id throws `StatementFileNotFoundError`. */
  setMonth(id: number, month: string | null): Promise<void>;
  /** Rejects a non-integer with a `StatementLibraryError`; a missing id throws `StatementFileNotFoundError`. */
  setEndingBalance(id: number, cents: number | null): Promise<void>;
  /** Records (or with null clears) the sha256 a month guess failed for; missing id throws. */
  setMonthGuessFailed(id: number, sha256: string | null): Promise<void>;
  /** Deletes the row and its chunks; never touches files on disk. */
  remove(id: number): Promise<void>;
  /** One atomic write: replaces the chunks, sets the index fields and clears `index_error`. */
  replaceChunks(
    fileId: number,
    model: string,
    chunks: StatementChunkInput[],
    pageCount?: number | null,
  ): Promise<void>;
  setIndexError(fileId: number, message: string): Promise<void>;
  /**
   * Chunks with their file facts. Month bounds are inclusive; files without a month are
   * included only when no month bound is given.
   */
  chunks(filter: StatementSearchFilter): Promise<StatementChunkWithFile[]>;
  /**
   * Like `chunks`, but one unreadable embedding is skipped and reported instead of failing the
   * read. With `match` only chunks whose text matches a word of `match.query` (FTS5 index, best
   * first, at most `match.limit`) are read.
   */
  readChunks(
    filter: StatementSearchFilter,
    match?: { query: string; limit: number },
  ): Promise<ChunkReadResult>;
  /** Files never indexed or indexed with another model. */
  needingIndex(model: string): Promise<StatementFile[]>;
  /** Points every row at `fromPath` to `toPath`; returns the number of rows changed. */
  repath(fromPath: string, toPath: string): Promise<number>;
  /**
   * Adds a library row for each archived, not undone import that has none; idempotent. With
   * `accountId` only that account's imports. Imports whose `(account, sha256)` was dismissed
   * are skipped.
   */
  backfillFromImports(accountId?: number): Promise<{ added: number; skipped: number }>;
  /** Archive folder names the account's files were stored under before it was renamed. */
  listFolderAliases(accountId: number): Promise<string[]>;
  /** Remembers one more old folder name for the account (idempotent). */
  addFolderAlias(accountId: number, folder: string): Promise<void>;
  /** sha256 values the user removed from the account's library; sync never re-adds them. */
  listDismissed(accountId: number): Promise<Set<string>>;
  dismiss(accountId: number, sha256: string): Promise<void>;
  undismiss(accountId: number, sha256: string): Promise<void>;
}
