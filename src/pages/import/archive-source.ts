/**
 * Archive an imported source file and record where it went. An archive failure never
 * undoes the import: it is returned as data so the page can show a non-blocking warning.
 */
import { archiveImportFile } from "../../import-archive";
import type { ImportArchive } from "../../core";

export type ArchiveOutcome =
  { kind: "archived"; path: string; deduplicated: boolean } | { kind: "failed"; reason: string };

export interface ArchiveSourceInput {
  sourcePath: string;
  accountLabel: string;
  year: number;
  /** Archive under this bare file name instead of the source file name. */
  targetName?: string;
  /** Persists the archive path + hash on the import record (e.g. `repos.statements.setArchive`). */
  record: (archive: ImportArchive) => Promise<void>;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function archiveSource(input: ArchiveSourceInput): Promise<ArchiveOutcome> {
  try {
    const result = await archiveImportFile({
      sourcePath: input.sourcePath,
      accountLabel: input.accountLabel,
      year: input.year,
      targetName: input.targetName,
    });
    await input.record({
      archived_path: result.archivedPath,
      archived_sha256: result.sha256,
    });
    return { kind: "archived", path: result.archivedPath, deduplicated: result.deduplicated };
  } catch (e) {
    return { kind: "failed", reason: reasonOf(e) };
  }
}

/** Text + tone for the archive feedback line. */
export function archiveFeedback(outcome: ArchiveOutcome): {
  tone: "success" | "warning";
  text: string;
} {
  if (outcome.kind === "failed") {
    return {
      tone: "warning",
      text: `Imported, but the source file could not be archived: ${outcome.reason}`,
    };
  }
  return {
    tone: "success",
    text: outcome.deduplicated ? "Already archived" : `Archived to ${outcome.path}`,
  };
}
