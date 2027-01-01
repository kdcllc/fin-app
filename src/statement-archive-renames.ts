/** Background pass that renames already-archived statement files on book open (task 09). */
import {
  archiveAccountLabel,
  archiveFolderName,
  archiveFolderOf,
  planStatementArchiveRenames,
  type ArchivedStatementRow,
  type Repositories,
  type StatementArchiveRename,
} from "./core";
import { renameArchivedStatements, type RenameResult } from "./import-archive";

export interface StatementArchiveRenameSummary {
  renamed: number;
  missing: number;
  errors: number;
  unchanged: number;
}

const BATCH_SIZE = 200;

/** Repos instances with a pass in flight, so a remount never runs two passes at once. */
const running = new WeakSet<Repositories>();

function baseName(path: string): string {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Puts a renamed file back, so the book that was left keeps matching its files. */
async function reverseRename(from: string, to: string): Promise<void> {
  try {
    const reverse = await renameArchivedStatements([{ from: to, toName: baseName(from) }]);
    if (reverse.some((r) => r.status !== "renamed")) {
      console.warn(`[statement-archive] reverse rename of ${to} did not complete`);
    }
  } catch (revertError) {
    console.warn(`[statement-archive] reverse rename failed: ${describe(revertError)}`);
  }
}

async function applyRenamed(
  repos: Repositories,
  plan: StatementArchiveRename,
  to: string,
  summary: StatementArchiveRenameSummary,
): Promise<void> {
  try {
    await repos.withTransaction(async (tx) => {
      const rows = await tx.statements.listArchivedStatementImports();
      // Negative ids stand for library-only (upload) rows; they have no import to update.
      for (const id of plan.importIds.filter((i) => i > 0)) {
        const row = rows.find((r) => r.importId === id);
        await tx.statements.setArchive(id, {
          archived_path: to,
          archived_sha256: row?.archivedSha256 ?? "",
        });
      }
      await tx.statementLibrary.repath(plan.from, to);
    });
    summary.renamed += 1;
  } catch (e) {
    summary.errors += 1;
    console.warn(`[statement-archive] database update failed for ${plan.from}: ${describe(e)}`);
    await reverseRename(plan.from, to);
  }
}

async function runPass(
  repos: Repositories,
  isLive: () => boolean,
): Promise<StatementArchiveRenameSummary> {
  const summary: StatementArchiveRenameSummary = {
    renamed: 0,
    missing: 0,
    errors: 0,
    unchanged: 0,
  };
  const imports = await repos.statements.listArchivedStatementImports();
  const library = await repos.statementLibrary.listAll();
  const names = new Map((await repos.ledger.listAccounts()).map((a) => [a.id, a.name]));

  // Remember the folder of files stored under an account's earlier name (renames keep the folder).
  for (const file of library) {
    if (!isLive()) return summary;
    const folder = archiveFolderOf(file.archivedPath);
    const name = names.get(file.accountId);
    if (folder === null || name === undefined) continue;
    if (folder !== archiveFolderName(archiveAccountLabel(name))) {
      await repos.statementLibrary.addFolderAlias(file.accountId, folder);
    }
  }

  // Uploads are renamed like imports; a negative id marks a row that has no import.
  const uploads: ArchivedStatementRow[] = library
    .filter((f) => f.source === "upload" && f.periodMonth !== null)
    .map((f) => ({
      importId: -f.id,
      archivedPath: f.archivedPath,
      archivedSha256: f.sha256,
      periodEnd: `${f.periodMonth}-01`,
      accountName: names.get(f.accountId) ?? null,
    }));
  const plans = planStatementArchiveRenames([...imports, ...uploads]);
  if (plans.length === 0) return summary;
  const byFrom = new Map(plans.map((p) => [p.from, p]));
  for (let i = 0; i < plans.length; i += BATCH_SIZE) {
    if (!isLive()) return summary;
    const batch = plans.slice(i, i + BATCH_SIZE);
    let results: RenameResult[];
    try {
      results = await renameArchivedStatements(
        batch.map((p) => ({ from: p.from, toName: p.toName })),
      );
    } catch (e) {
      summary.errors += batch.length;
      console.warn(`[statement-archive] rename request failed: ${describe(e)}`);
      continue;
    }
    for (const result of results) {
      const plan = byFrom.get(result.from);
      if (result.status === "renamed" && plan !== undefined && result.to !== null) {
        if (!isLive()) {
          // The book was switched mid-batch: no row write may reach the new book.
          await reverseRename(plan.from, result.to);
          continue;
        }
        await applyRenamed(repos, plan, result.to, summary);
      } else if (result.status === "missing") {
        summary.missing += 1;
      } else if (result.status === "unchanged") {
        summary.unchanged += 1;
      } else if (result.status === "error") {
        summary.errors += 1;
        console.warn(`[statement-archive] ${result.from}: ${result.message ?? "rename failed"}`);
      }
    }
  }
  return summary;
}

/**
 * Starts the idempotent rename pass; read-only sessions skip it. Fire-and-forget: it never
 * throws or rejects, and a pass already running for the same repos is not doubled.
 */
export function startStatementArchiveRenames(
  repos: Repositories,
  opts: {
    readOnly: boolean;
    onSummary?: (s: StatementArchiveRenameSummary) => void;
    /** Turns false when the book was switched; the pass then stops renaming and writing rows. */
    isLive?: () => boolean;
  },
): void {
  if (opts.readOnly || running.has(repos)) return;
  running.add(repos);
  void (async () => {
    try {
      const summary = await runPass(repos, opts.isLive ?? (() => true));
      console.info(
        `[statement-archive] renamed ${summary.renamed}, missing ${summary.missing}, errors ${summary.errors}`,
      );
      if (opts.isLive?.() ?? true) opts.onSummary?.(summary);
    } catch (e) {
      console.warn(`[statement-archive] rename pass failed: ${describe(e)}`);
    } finally {
      running.delete(repos);
    }
  })();
}
