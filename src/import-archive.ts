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
