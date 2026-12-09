/**
 * Archive records for imported source files: pure helpers shared by the
 * statement-import and import-log repositories and the import UI.
 */
import { ValidationError } from "./errors";

/** Where an import's source file was archived and its content hash. */
export interface ImportArchive {
  archived_path: string;
  /** 64 lowercase hex characters. */
  archived_sha256: string;
}

/** Thrown by `setArchive` when the import row does not exist. */
export class ImportRecordNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportRecordNotFoundError";
  }
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})/;

/** @throws ValidationError on an empty path or a sha256 that is not 64 lowercase hex. */
export function validateImportArchive(archive: ImportArchive): void {
  if (typeof archive.archived_path !== "string" || archive.archived_path.trim() === "") {
    throw new ValidationError("archived_path must not be empty");
  }
  if (
    typeof archive.archived_sha256 !== "string" ||
    !SHA256_PATTERN.test(archive.archived_sha256)
  ) {
    throw new ValidationError("archived_sha256 must be 64 lowercase hex characters");
  }
}

function yearOf(value: string | null): number | null {
  if (value === null) return null;
  const m = ISO_DATE_PATTERN.exec(value.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }
  return year;
}

/** Year of `periodEnd` when a valid ISO date, else of `importedAt`, else `now`'s year. */
export function archiveYear(
  periodEnd: string | null,
  importedAt: string | null,
  now: Date,
): number {
  return yearOf(periodEnd) ?? yearOf(importedAt) ?? now.getFullYear();
}

/** Trimmed account name, or "Unassigned" when missing or blank. */
export function archiveAccountLabel(name: string | null): string {
  const trimmed = name?.trim() ?? "";
  return trimmed === "" ? "Unassigned" : trimmed;
}
