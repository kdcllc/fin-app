/** Background pass that renames already-archived statement files on book open (task 09). */
import {
  planStatementArchiveRenames,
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

async function applyRenamed(
  repos: Repositories,
  plan: StatementArchiveRename,
  to: string,
  summary: StatementArchiveRenameSummary,
): Promise<void> {
  try {
    await repos.withTransaction(async (tx) => {
      const rows = await tx.statements.listArchivedStatementImports();
      for (const id of plan.importIds) {
        const row = rows.find((r) => r.importId === id);
        await tx.statements.setArchive(id, {
          archived_path: to,
          archived_sha256: row?.archivedSha256 ?? "",
        });
      }
    });
    summary.renamed += 1;
  } catch (e) {
    summary.errors += 1;
    console.warn(`[statement-archive] database update failed for ${plan.from}: ${describe(e)}`);
    try {
      const reverse = await renameArchivedStatements([{ from: to, toName: baseName(plan.from) }]);
      if (reverse.some((r) => r.status !== "renamed")) {
        console.warn(`[statement-archive] reverse rename of ${to} did not complete`);
      }
    } catch (revertError) {
      console.warn(`[statement-archive] reverse rename failed: ${describe(revertError)}`);
    }
  }
}

async function runPass(repos: Repositories): Promise<StatementArchiveRenameSummary> {
  const summary: StatementArchiveRenameSummary = {
    renamed: 0,
    missing: 0,
    errors: 0,
    unchanged: 0,
  };
  const rows = await repos.statements.listArchivedStatementImports();
  const plans = planStatementArchiveRenames(rows);
  if (plans.length === 0) return summary;
  const byFrom = new Map(plans.map((p) => [p.from, p]));
  for (let i = 0; i < plans.length; i += BATCH_SIZE) {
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
  },
): void {
  if (opts.readOnly || running.has(repos)) return;
  running.add(repos);
  void (async () => {
    try {
      const summary = await runPass(repos);
      console.info(
        `[statement-archive] renamed ${summary.renamed}, missing ${summary.missing}, errors ${summary.errors}`,
      );
      opts.onSummary?.(summary);
    } catch (e) {
      console.warn(`[statement-archive] rename pass failed: ${describe(e)}`);
    } finally {
      running.delete(repos);
    }
  })();
}
