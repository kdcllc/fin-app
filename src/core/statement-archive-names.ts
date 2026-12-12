import { archiveAccountLabel } from "./import-archive";

/** Pure naming for archived statement files (design-brief D3); no I/O. */

/** One `statement_imports` row that has an archived file. */
export interface ArchivedStatementRow {
  importId: number;
  archivedPath: string;
  archivedSha256: string;
  periodEnd: string | null;
  accountName: string | null;
}

/** One planned rename of an archived file within its own directory. */
export interface StatementArchiveRename {
  /** Lowest id among the rows sharing `from`. */
  importId: number;
  /** Every row sharing `from` (statement files with identical bytes are archived once). */
  importIds: number[];
  from: string;
  toName: string;
}

const PERIOD_PATTERN = /^(\d{4})-(\d{2})-(\d{2})/;

function validPeriodMonth(periodEnd: string | null): string | null {
  const m = periodEnd === null ? null : PERIOD_PATTERN.exec(periodEnd);
  if (m === null) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }
  return `${m[1]}-${m[2]}`;
}

/** Mirrors Rust `sanitize_component` (src-tauri/src/import_archive.rs:39). */
function sanitizeComponent(label: string): string {
  const replaced = label.replace(/[^A-Za-z0-9 ._-]/gu, "_");
  const trimmed = replaced.replace(/^[ .]+|[ .]+$/g, "");
  return trimmed === "" ? "Unassigned" : trimmed;
}

function splitExtension(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return { stem: name, ext: "" };
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

function baseName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

/**
 * Target file name `<account label> YYYY-MM.<ext>`; falls back to `originalName` when
 * `periodEnd` is not a valid ISO date.
 */
export function statementArchiveFileName(
  accountLabel: string,
  periodEnd: string | null,
  originalName: string,
): string {
  const month = validPeriodMonth(periodEnd);
  if (month === null) return originalName;
  const label = sanitizeComponent(archiveAccountLabel(accountLabel));
  return `${label} ${month}${splitExtension(originalName).ext.toLowerCase()}`;
}

function isAlreadyNamed(current: string, target: string): boolean {
  if (current === target) return true;
  const { stem, ext } = splitExtension(target);
  const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escape(stem)} \\(\\d+\\)${escape(ext)}$`).test(current);
}

/** Plans one rename per distinct archived path that is not already named as targeted. */
export function planStatementArchiveRenames(
  rows: ArchivedStatementRow[],
): StatementArchiveRename[] {
  const byPath = new Map<string, StatementArchiveRename>();
  for (const row of rows) {
    if (row.archivedPath.trim() === "") continue;
    const current = baseName(row.archivedPath);
    const target = statementArchiveFileName(row.accountName ?? "", row.periodEnd, current);
    if (validPeriodMonth(row.periodEnd) === null || isAlreadyNamed(current, target)) continue;
    const existing = byPath.get(row.archivedPath);
    if (existing === undefined) {
      byPath.set(row.archivedPath, {
        importId: row.importId,
        importIds: [row.importId],
        from: row.archivedPath,
        toName: target,
      });
    } else {
      existing.importIds.push(row.importId);
      existing.importId = Math.min(existing.importId, row.importId);
    }
  }
  return [...byPath.values()];
}
