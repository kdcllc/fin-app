import { invoke } from "@tauri-apps/api/core";

export interface ArchiveImportFileInput {
  sourcePath: string;
  accountLabel: string;
  year: number;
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
  const { sourcePath, accountLabel, year } = input;
  return invoke<ArchiveImportFileResult>("archive_import_file", {
    sourcePath,
    accountLabel,
    year,
  });
}
