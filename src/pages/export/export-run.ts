/** The work behind each Export page button: select, write the text, save. No UI. */
import {
  selectForExport,
  toIif,
  toQboCsv,
  toQif,
  type ExportAccountSkip,
  type ExportFormat,
  type ExportRequest,
  type ExportSkip,
  type IifExtraBlocks,
  type Repositories,
} from "../../core";
import type { ModuleExporter } from "../../modules/types";

export type ExportKind = "qif" | "iif" | "csv";

export interface ExportRunInput {
  repos: Repositories;
  kind: ExportKind;
  request: ExportRequest;
  /** Installed modules' export hooks only. */
  hooks: readonly ModuleExporter[];
  /** QuickBooks Online CSV: the one bank or card account. */
  csvAccountId?: number;
  /** Returns the chosen path, or null when the dialog is cancelled. */
  pickSavePath: (defaultName: string, kind: ExportKind) => Promise<string | null>;
  writeFile: (path: string, contents: string, format: ExportFormat) => Promise<void>;
}

export type ExportRunResult =
  | { status: "cancelled" }
  | { status: "empty" }
  | {
      status: "saved";
      path: string;
      transactions: number;
      skipped: ExportSkip[];
      notes: string[];
    };

export async function collectSkips(
  repos: Repositories,
  hooks: readonly ModuleExporter[],
): Promise<ExportAccountSkip[]> {
  const out: ExportAccountSkip[] = [];
  for (const h of hooks) if (h.skipAccounts) out.push(...(await h.skipAccounts(repos)));
  return out;
}

export function exportFileName(kind: ExportKind, request: ExportRequest): string {
  return `fin-app-${request.from}-to-${request.to}.${kind}`;
}

/** Runs one export. Nothing is written when there is nothing to export or the dialog is cancelled. */
export async function runExport(input: ExportRunInput): Promise<ExportRunResult> {
  const { repos, kind, request, hooks } = input;
  const skips = await collectSkips(repos, hooks);
  const selection = await selectForExport(repos, request, skips);

  let extra: IifExtraBlocks = { lists: [], notes: [] };
  if (kind === "iif") {
    for (const h of hooks) {
      if (!h.iifLists) continue;
      const part = await h.iifLists(repos, request);
      extra = { lists: [...extra.lists, ...part.lists], notes: [...extra.notes, ...part.notes] };
    }
  }
  const hasListRows = extra.lists.some((l) => l.rows.length > 0);
  if (selection.transactions.length === 0 && !hasListRows) return { status: "empty" };

  let text: string;
  let notes: string[] = [];
  if (kind === "qif") {
    const r = toQif(selection);
    text = r.text;
    notes = r.notes;
  } else if (kind === "iif") {
    const r = toIif(selection, extra);
    text = r.text;
    notes = r.notes;
  } else {
    if (input.csvAccountId === undefined) throw new Error("Choose an account first.");
    text = toQboCsv(selection, input.csvAccountId);
  }

  const path = await input.pickSavePath(exportFileName(kind, request), kind);
  if (path === null) return { status: "cancelled" };
  await input.writeFile(path, text, kind);
  return {
    status: "saved",
    path,
    transactions: selection.transactions.length,
    skipped: selection.skipped,
    notes,
  };
}
