import { useMemo, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  annotateImportRowsWithDedup,
  archiveYear,
  buildPayeeProposals,
  commitReviewedImport,
  DatabaseLockedError,
  normalizePayeeLabel,
  parsePaymentCells,
  type ImportCommitProgress,
  type ImportCommitStage,
  type ImportLogEntry,
  type ImportReviewRow,
  type Repositories,
} from "../core";
import {
  Button,
  Card,
  DataTable,
  DateInput,
  EmptyState,
  InlineAlert,
  PageHeader,
  Money,
  Select,
  Spinner,
  StatusBar,
  TextInput,
  type DataTableColumn,
} from "../components";
import { formatCents, parseCurrencyToCents } from "../ui-format";
import { WizardSteps } from "./import/WizardSteps";
import { archiveFeedback, archiveSource } from "./import/archive-source";
import { readXlsxWorkbookRaw, type RawWorkbookPayload } from "../xlsx-reader";

interface ImportPageProps {
  repos: Repositories;
  pickWorkbookPath?: () => Promise<string | null>;
  readWorkbook?: (path: string) => Promise<RawWorkbookPayload>;
  /** Optional hook for app-level busy-guard during import commit. */
  onBusyChange?: (busy: boolean) => void;
}

interface UnparsedReviewCell {
  id: string;
  sheet: string;
  row: number;
  col: number;
  payee_label: string;
  raw_text: string;
  edited_text: string;
  state: "pending" | "skipped" | "fixed";
  error: string | null;
}

type WizardStep = "pick" | "review" | "done";

function rowCoordLabel(
  row: Pick<ImportReviewRow, "source_sheet" | "source_row" | "source_col" | "occurrence_index">,
): string {
  return `${row.source_sheet}!R${row.source_row}C${row.source_col}#${row.occurrence_index}`;
}

function unparsedCoordLabel(cell: Pick<UnparsedReviewCell, "sheet" | "row" | "col">): string {
  return `${cell.sheet}!R${cell.row}C${cell.col}`;
}

function toUiErrorMessage(error: unknown): string {
  if (error instanceof DatabaseLockedError) {
    return "Database is locked by another program — most likely an external SQLite tool (for example the sqlite3 CLI or DB Browser) has this book file open. Close it, then try again.";
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Commit progress is per-stage (see `ImportCommitStage`): the pre-commit
 * stages advance a determinate step bar, while "committing" is one atomic
 * batch with no meaningful per-row signal — it renders as indeterminate.
 */
const COMMIT_STAGE_STEP: Record<ImportCommitStage, number | null> = {
  reading: 1,
  annotating: 2,
  building: 3,
  committing: null,
  done: 4,
};

const COMMIT_STAGE_STEP_MAX = 4;

function commitStageLabel(progress: ImportCommitProgress): string {
  const rowCount = progress.total_rows.toLocaleString("en-US");
  switch (progress.stage) {
    case "reading":
      return "Reading existing records…";
    case "annotating":
      return `Checking ${rowCount} payments for duplicates…`;
    case "building":
      return `Preparing ${rowCount} payments…`;
    case "committing":
      return "Writing to database…";
    case "done":
      return "Import committed.";
  }
}

async function hashWorkbookSemanticPayload(payload: RawWorkbookPayload): Promise<string> {
  const source = JSON.stringify(payload);
  if (typeof crypto !== "undefined" && "subtle" in crypto) {
    const bytes = new TextEncoder().encode(source);
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return source;
}

export function ImportPage({
  repos,
  pickWorkbookPath,
  readWorkbook = readXlsxWorkbookRaw,
  onBusyChange,
}: ImportPageProps) {
  const [step, setStep] = useState<WizardStep>("pick");
  const [filePath, setFilePath] = useState<string | null>(null);
  const [contentHash, setContentHash] = useState<string>("");
  const [rows, setRows] = useState<ImportReviewRow[]>([]);
  const [unparsedCells, setUnparsedCells] = useState<UnparsedReviewCell[]>([]);
  const [loading, setLoading] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [commitProgress, setCommitProgress] = useState<ImportCommitProgress | null>(null);
  const [workbookWarnings, setWorkbookWarnings] = useState<string[]>([]);
  const [previousImportByHash, setPreviousImportByHash] = useState<ImportLogEntry | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [archiveNote, setArchiveNote] = useState<{
    tone: "success" | "warning";
    text: string;
  } | null>(null);

  const unresolvedUnparsedCount = useMemo(
    () => unparsedCells.filter((cell) => cell.state === "pending").length,
    [unparsedCells],
  );

  const unresolvedPotentialDuplicates = useMemo(
    () =>
      rows.filter((row) => row.dedup.kind === "potential_duplicate" && row.dedup.decision === null)
        .length,
    [rows],
  );

  const rowValidationErrors = useMemo(
    () =>
      rows.filter(
        (row) =>
          row.payee_name.trim().length === 0 ||
          row.account_name.trim().length === 0 ||
          row.date.trim().length === 0 ||
          !Number.isInteger(row.amount_cents),
      ).length,
    [rows],
  );

  const commitDisabled =
    committing ||
    rows.length === 0 ||
    unresolvedUnparsedCount > 0 ||
    unresolvedPotentialDuplicates > 0 ||
    rowValidationErrors > 0;

  async function chooseWorkbook() {
    setError(null);
    setStatusMessage(null);
    setArchiveNote(null);
    setWorkbookWarnings([]);
    setPreviousImportByHash(null);
    setLoading(true);

    try {
      const chosenPath =
        pickWorkbookPath !== undefined
          ? await pickWorkbookPath()
          : ((await open({
              multiple: false,
              directory: false,
              title: "Choose workbook to import",
              filters: [{ name: "Excel Workbook", extensions: ["xlsx"] }],
            })) as string | null);

      if (!chosenPath) {
        setLoading(false);
        return;
      }

      const payload = await readWorkbook(chosenPath);
      const semanticPayloadHash = await hashWorkbookSemanticPayload(payload);
      const nextContentHash = payload.fileSha256 || semanticPayloadHash;
      const priorImport = await repos.importLog.findLatestByContentHash(nextContentHash);
      const nextRows: ImportReviewRow[] = [];
      const nextUnparsed: UnparsedReviewCell[] = [];

      for (const sheet of payload.sheets) {
        for (const cell of sheet.nonEmptyCells) {
          if (cell.row <= 1 || cell.col <= 1) continue;

          const rowCells = sheet.rows[cell.row - 1] ?? [];
          const rawPayeeLabel = (rowCells[0] ?? "").trim();
          if (rawPayeeLabel.length === 0) {
            nextUnparsed.push({
              id: `${sheet.name}:${cell.row}:${cell.col}:missing-payee`,
              sheet: sheet.name,
              row: cell.row,
              col: cell.col,
              payee_label: "",
              raw_text: cell.value,
              edited_text: cell.value,
              state: "pending",
              error:
                "Missing payee label for non-empty payment cell. Skip or fix in source workbook.",
            });
            continue;
          }

          const normalized = normalizePayeeLabel(rawPayeeLabel);
          const parsed = parsePaymentCells([
            {
              sheet: sheet.name,
              row: cell.row,
              col: cell.col,
              text: cell.value,
            },
          ]);

          if (parsed.unparsed.length > 0) {
            const unparsed = parsed.unparsed[0];
            nextUnparsed.push({
              id: `${unparsed.sheet}:${unparsed.row}:${unparsed.col}`,
              sheet: unparsed.sheet,
              row: unparsed.row,
              col: unparsed.col,
              payee_label: rawPayeeLabel,
              raw_text: unparsed.raw_text,
              edited_text: unparsed.raw_text,
              state: "pending",
              error: null,
            });
            continue;
          }

          for (const record of parsed.parsed) {
            nextRows.push({
              id: `${record.sheet}:${record.row}:${record.col}:${record.occurrence_index}`,
              payee_name: normalized.payee,
              account_name:
                normalized.account_hint.payment_method ??
                (normalized.account_hint.last4
                  ? `Account ${normalized.account_hint.last4}`
                  : "Checking"),
              account_kind: "checking",
              category_name: normalized.category_suggestion,
              date: record.date,
              amount_cents: record.amount_cents,
              source_sheet: record.sheet,
              source_row: record.row,
              source_col: record.col,
              occurrence_index: record.occurrence_index,
              memo: null,
              dedup: { kind: "new" },
            });
          }
        }
      }

      const dedupedRows = await annotateImportRowsWithDedup(repos, nextRows);

      const nextWorkbookWarnings = payload.warnings.map((warning) => {
        if (warning.kind === "skipped_non_year_sheet") {
          return `Skipped sheet "${warning.sheet_name}": ${warning.reason}.`;
        }
        return "Workbook warning detected during read.";
      });

      setRows(dedupedRows);
      setUnparsedCells(nextUnparsed);
      setFilePath(chosenPath);
      setContentHash(nextContentHash);
      setWorkbookWarnings(nextWorkbookWarnings);
      setPreviousImportByHash(priorImport);
      setStep("review");
    } catch (e) {
      setError(toUiErrorMessage(e));
    } finally {
      setLoading(false);
    }
  }

  function patchRow(id: string, patch: Partial<ImportReviewRow>) {
    setRows((current) =>
      current.map((row) => {
        if (row.id !== id) return row;
        return { ...row, ...patch };
      }),
    );
  }

  async function refreshDedup() {
    setRows((current) => current.map((row) => ({ ...row, dedup: { kind: "new" } })));
    const annotated = await annotateImportRowsWithDedup(repos, rows);
    setRows(annotated);
  }

  function markSkipUnparsed(id: string) {
    setUnparsedCells((current) =>
      current.map((cell) =>
        cell.id === id
          ? {
              ...cell,
              state: "skipped",
              error: null,
            }
          : cell,
      ),
    );
  }

  async function reparseUnparsed(id: string) {
    const target = unparsedCells.find((cell) => cell.id === id);
    if (!target) return;

    if (target.payee_label.trim().length === 0) {
      setUnparsedCells((current) =>
        current.map((cell) =>
          cell.id === id
            ? {
                ...cell,
                error:
                  "Missing payee label for non-empty payment cell. Skip or fix in source workbook.",
              }
            : cell,
        ),
      );
      return;
    }

    const parsed = parsePaymentCells([
      {
        sheet: target.sheet,
        row: target.row,
        col: target.col,
        text: target.edited_text,
      },
    ]);

    if (parsed.unparsed.length > 0) {
      setUnparsedCells((current) =>
        current.map((cell) =>
          cell.id === id ? { ...cell, error: "Still unparsed. Use MM/DD $amount or skip." } : cell,
        ),
      );
      return;
    }

    const normalized = normalizePayeeLabel(target.payee_label);
    const insertedRows: ImportReviewRow[] = parsed.parsed.map((record) => ({
      id: `${record.sheet}:${record.row}:${record.col}:${record.occurrence_index}:fixed`,
      payee_name: normalized.payee,
      account_name:
        normalized.account_hint.payment_method ??
        (normalized.account_hint.last4 ? `Account ${normalized.account_hint.last4}` : "Checking"),
      account_kind: "checking",
      category_name: normalized.category_suggestion,
      date: record.date,
      amount_cents: record.amount_cents,
      source_sheet: record.sheet,
      source_row: record.row,
      source_col: record.col,
      occurrence_index: record.occurrence_index,
      memo: null,
      dedup: { kind: "new" },
    }));

    const deduped = await annotateImportRowsWithDedup(repos, [...rows, ...insertedRows]);
    setRows(deduped);

    setUnparsedCells((current) =>
      current.map((cell) =>
        cell.id === id
          ? {
              ...cell,
              state: "fixed",
              error: null,
            }
          : cell,
      ),
    );
  }

  async function commitImport() {
    if (!filePath) return;

    setError(null);
    setStatusMessage(null);
    setArchiveNote(null);
    setCommitting(true);
    setCommitProgress(null);
    try {
      onBusyChange?.(true);
      const result = await commitReviewedImport(repos, {
        source_file: filePath,
        content_hash: contentHash,
        rows,
        on_progress: setCommitProgress,
      });

      setStatusMessage(
        `Imported ${result.inserted_count} rows (${result.skipped_exact_duplicates} exact duplicates skipped, ${result.skipped_potential_duplicates} potential duplicates skipped).`,
      );
      setStep("done");

      const accountNames = Array.from(new Set(rows.map((row) => row.account_name.trim())));
      const outcome = await archiveSource({
        sourcePath: filePath,
        accountLabel: accountNames.length === 1 ? accountNames[0] : "Spreadsheet imports",
        year: archiveYear(null, null, new Date()),
        record: (archive) => repos.importLog.setArchive(result.import_log_id, archive),
      });
      setArchiveNote(archiveFeedback(outcome));
    } catch (e) {
      setError(toUiErrorMessage(e));
    } finally {
      onBusyChange?.(false);
      setCommitting(false);
      setCommitProgress(null);
    }
  }

  const payeeProposals = useMemo(
    () => buildPayeeProposals(rows.map((row) => row.payee_name)),
    [rows],
  );
  const totalCents = useMemo(() => rows.reduce((sum, row) => sum + row.amount_cents, 0), [rows]);
  const busy = loading || committing;

  function editUnparsed(id: string, value: string) {
    setUnparsedCells((current) =>
      current.map((entry) =>
        entry.id === id ? { ...entry, edited_text: value, error: null } : entry,
      ),
    );
  }

  const unparsedColumns: Array<DataTableColumn<UnparsedReviewCell>> = [
    { id: "source", header: "Source", cell: (cell) => unparsedCoordLabel(cell), width: "md" },
    { id: "payee", header: "Payee label", cell: (cell) => cell.payee_label, width: "md" },
    { id: "raw", header: "Raw text", cell: (cell) => cell.raw_text, width: "md" },
    {
      id: "fix",
      header: "Fix",
      width: "lg",
      cell: (cell) => (
        <>
          <TextInput
            aria-label={`Fix for ${unparsedCoordLabel(cell)}`}
            value={cell.edited_text}
            disabled={cell.state !== "pending"}
            onChange={(e) => editUnparsed(cell.id, e.currentTarget.value)}
          />
          {cell.error && <div className="import-cell-error">{cell.error}</div>}
        </>
      ),
    },
    {
      id: "status",
      header: "Status",
      width: "sm",
      cell: (cell) => (
        <>
          <span className="import-flag">Unparsed</span> {cell.state}
        </>
      ),
    },
    {
      id: "actions",
      header: "Actions",
      width: "md",
      cell: (cell) => (
        <div className="import-row-actions">
          <Button
            size="sm"
            disabled={cell.state !== "pending"}
            onClick={() => void reparseUnparsed(cell.id)}
          >
            Reparse
          </Button>
          <Button
            size="sm"
            disabled={cell.state !== "pending"}
            onClick={() => markSkipUnparsed(cell.id)}
          >
            Skip cell
          </Button>
        </div>
      ),
    },
  ];

  const rowColumns: Array<DataTableColumn<ImportReviewRow>> = [
    { id: "source", header: "Source", cell: (row) => rowCoordLabel(row), width: "md" },
    {
      id: "payee",
      header: "Payee",
      width: "lg",
      cell: (row) => (
        <TextInput
          aria-label={`Payee for ${rowCoordLabel(row)}`}
          value={row.payee_name}
          onChange={(e) => patchRow(row.id, { payee_name: e.currentTarget.value })}
        />
      ),
    },
    {
      id: "account",
      header: "Account",
      width: "md",
      cell: (row) => (
        <TextInput
          aria-label={`Account for ${rowCoordLabel(row)}`}
          value={row.account_name}
          onChange={(e) => patchRow(row.id, { account_name: e.currentTarget.value })}
        />
      ),
    },
    {
      id: "category",
      header: "Category",
      width: "md",
      cell: (row) => (
        <TextInput
          aria-label={`Category for ${rowCoordLabel(row)}`}
          value={row.category_name ?? ""}
          onChange={(e) => {
            const value = e.currentTarget.value;
            patchRow(row.id, { category_name: value.trim().length > 0 ? value : null });
          }}
        />
      ),
    },
    {
      id: "date",
      header: "Date",
      width: "md",
      cell: (row) => (
        <DateInput
          aria-label={`Date for ${rowCoordLabel(row)}`}
          value={row.date}
          onChange={(iso) => patchRow(row.id, { date: iso })}
        />
      ),
    },
    {
      id: "amount",
      header: "Amount",
      width: "sm",
      align: "end",
      cell: (row) => (
        <TextInput
          className="import-amount-input"
          inputMode="decimal"
          aria-label={`Amount for ${rowCoordLabel(row)}`}
          value={formatCents(row.amount_cents, { currency: false })}
          onChange={(e) => {
            const parsed = parseCurrencyToCents(e.currentTarget.value.trim().replace(/^\+/, ""));
            if (parsed !== null) {
              patchRow(row.id, { amount_cents: parsed });
            }
          }}
        />
      ),
    },
    {
      id: "dedup",
      header: "Duplicate review",
      width: "lg",
      cell: (row) => {
        if (row.dedup.kind === "new") return <span>new</span>;
        if (row.dedup.kind === "exact_duplicate") return <span>exact duplicate (auto-skip)</span>;
        const matchCount = row.dedup.match_count;
        return (
          <div className="import-dedup">
            <span className="import-flag">Possible duplicate</span>
            <span>{matchCount} similar row(s)</span>
            <Select
              aria-label={`Duplicate decision for ${rowCoordLabel(row)}`}
              value={row.dedup.decision ?? ""}
              onChange={(e) => {
                const decision = e.currentTarget.value;
                patchRow(row.id, {
                  dedup: {
                    kind: "potential_duplicate",
                    match_count: matchCount,
                    decision: decision === "keep" || decision === "skip" ? decision : null,
                  },
                });
              }}
            >
              <option value="">choose…</option>
              <option value="keep">keep row</option>
              <option value="skip">skip row</option>
            </Select>
          </div>
        );
      },
    },
  ];

  return (
    <section className="page import-page">
      <PageHeader
        title="Import"
        subtitle="Pick a workbook, review parsed rows, resolve issues, then commit atomically."
      />

      <WizardSteps
        current={step}
        steps={[
          { id: "pick", label: "Choose file" },
          { id: "review", label: "Review" },
          { id: "done", label: "Result" },
        ]}
      />

      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {statusMessage !== null && <InlineAlert tone="success">{statusMessage}</InlineAlert>}
      {archiveNote !== null && (
        <InlineAlert tone={archiveNote.tone}>{archiveNote.text}</InlineAlert>
      )}

      <Card title="Workbook">
        <div className="import-actions">
          <Button
            variant={step === "review" ? "secondary" : "primary"}
            disabled={busy}
            onClick={() => void chooseWorkbook()}
          >
            {loading ? "Loading workbook…" : "Choose workbook"}
          </Button>
          {step === "review" && (
            <Button disabled={busy} onClick={() => void refreshDedup()}>
              Refresh duplicate check
            </Button>
          )}
          <Button variant="primary" disabled={commitDisabled} onClick={() => void commitImport()}>
            {committing ? "Committing…" : "Commit import"}
          </Button>
          {busy && <Spinner label={loading ? "Loading workbook" : "Committing import"} />}
        </div>

        {committing && commitProgress !== null && (
          <div className="import-commit-progress" role="status">
            {COMMIT_STAGE_STEP[commitProgress.stage] === null ? (
              <progress aria-label="Commit progress" />
            ) : (
              <progress
                aria-label="Commit progress"
                value={COMMIT_STAGE_STEP[commitProgress.stage] ?? 0}
                max={COMMIT_STAGE_STEP_MAX}
              />
            )}
            <span>{commitStageLabel(commitProgress)}</span>
          </div>
        )}

        {filePath && (
          <p className="import-file">
            Workbook: <code>{filePath}</code>
          </p>
        )}
      </Card>

      {previousImportByHash !== null && (
        <InlineAlert tone="warning">
          Warning: this exact workbook file hash was imported before (import #
          {previousImportByHash.id} at {previousImportByHash.imported_at} from{" "}
          {previousImportByHash.source_file}).
        </InlineAlert>
      )}

      {workbookWarnings.map((warning) => (
        <InlineAlert key={warning} tone="warning">
          Workbook warning: {warning}
        </InlineAlert>
      ))}

      {unresolvedUnparsedCount > 0 && (
        <InlineAlert tone="warning">
          {unresolvedUnparsedCount} unparsed cell(s) must be fixed or skipped before commit.
        </InlineAlert>
      )}
      {unresolvedPotentialDuplicates > 0 && (
        <InlineAlert tone="warning">
          {unresolvedPotentialDuplicates} potential duplicate row(s) require keep/skip decisions.
        </InlineAlert>
      )}
      {rowValidationErrors > 0 && (
        <InlineAlert tone="warning">
          {rowValidationErrors} row(s) have invalid required fields.
        </InlineAlert>
      )}

      {unparsedCells.length > 0 && (
        <Card title="Unparsed cells" className="import-unparsed">
          <DataTable
            aria-label="Unparsed cells"
            columns={unparsedColumns}
            rows={unparsedCells}
            getRowId={(cell) => cell.id}
          />
        </Card>
      )}

      <Card title="Editable payment rows">
        {rows.length > 0 && (
          <StatusBar
            items={[
              { id: "rows", label: "Rows", value: rows.length },
              { id: "total", label: "Total", value: <Money cents={totalCents} /> },
            ]}
          />
        )}
        <DataTable
          aria-label="Payment rows"
          columns={rowColumns}
          rows={rows}
          getRowId={(row) => row.id}
          zebra
          emptyState={
            !loading && error === null ? (
              <EmptyState title="No parsed rows yet. Pick a workbook to begin." />
            ) : undefined
          }
        />
      </Card>

      {payeeProposals.length > 0 && (
        <Card title="Payee normalization preview">
          <ul className="import-payee-proposals">
            {payeeProposals.map((proposal) => (
              <li key={proposal.payee}>
                <strong>{proposal.payee}</strong> ({proposal.labels.length} label variant(s))
              </li>
            ))}
          </ul>
        </Card>
      )}
    </section>
  );
}
