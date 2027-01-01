import { invoke } from "@tauri-apps/api/core";

export interface ArchiveImportFileInput {
  sourcePath: string;
  accountLabel: string;
  year: number;
  /** Archive under this bare file name instead of the source file name. */
  targetName?: string;
}

export interface ArchiveImportFileResult {
  archivedPath: string;
  sha256: string;
  deduplicated: boolean;
}

/** Copy an imported source file into `<book dir>/statements/<account>/<year>/` (sha256-deduped). */
export async function archiveImportFile(
  input: ArchiveImportFileInput,
): Promise<ArchiveImportFileResult> {
  const { sourcePath, accountLabel, year, targetName } = input;
  return invoke<ArchiveImportFileResult>("archive_import_file", {
    sourcePath,
    accountLabel,
    year,
    ...(targetName !== undefined ? { targetName } : {}),
  });
}

export interface RenameRequest {
  from: string;
  toName: string;
}

export type RenameStatus = "renamed" | "missing" | "unchanged" | "error";

export interface RenameResult {
  from: string;
  to: string | null;
  status: RenameStatus;
  message: string | null;
}

/** Rename archived statement files in place (confined to `<book dir>/statements/`, never overwrites). */
export async function renameArchivedStatements(renames: RenameRequest[]): Promise<RenameResult[]> {
  return invoke<RenameResult[]>("rename_archived_statements", { renames });
}

export interface DeleteResult {
  path: string;
  status: "deleted" | "missing" | "error";
  message: string | null;
}

/** Delete archived statement files (confined to `<book dir>/statements/`; a missing file is not an error). */
export async function deleteStatementFiles(paths: string[]): Promise<DeleteResult[]> {
  return invoke<DeleteResult[]>("delete_statement_files", { paths });
}

export interface ArchivedStatementFile {
  path: string;
  name: string;
  year: number;
  sha256: string;
}

/** The folder listing: the statement files found and what could not be listed (never dropped silently). */
export interface ArchiveListing {
  files: ArchivedStatementFile[];
  /** Unreadable folders, odd names and listing cuts, each as a line of text. */
  skipped: string[];
}

/** Lists the statement files in `<book dir>/statements/<account>/` (read-only; never changes files). */
export async function listStatementArchiveFiles(accountLabel: string): Promise<ArchiveListing> {
  return invoke<ArchiveListing>("list_statement_archive_files", { accountLabel });
}
