/**
 * The statement import history card with Undo: every statement import, its counts, its archived
 * file and an Undo for imports that can still be undone. The Statements page shows it below the
 * import; the Import page shows it on its own. Data access goes through `repos` and the core
 * public entry only.
 */
import { useEffect, useRef, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  deleteUndoneStatementImport,
  listStatementImports,
  prepareUndoneImportDelete,
  undoStatementImport,
  type Repositories,
  type StatementImportSummary,
} from "../../core";
import {
  Button,
  Card,
  ConfirmDialog,
  DataTable,
  EmptyState,
  InlineAlert,
  Spinner,
  Toast,
  TOAST_DURATION_MS,
  type DataTableColumn,
} from "../../components";
import { useAccountChanges } from "../../account-changes";
import { useBookReadOnly } from "../../book-access";
import { deleteStatementFiles } from "../../import-archive";
import { PDF_METHOD_LABELS } from "./pdf-import/usePdfImport";

export interface StatementImportHistoryProps {
  repos: Repositories;
  /** A new value loads the history again (after an import, or when the host page comes back). */
  refreshKey?: number;
  /**
   * True while the host shows an error of its own: the card then shows neither its loading
   * spinner nor its empty message, as the Statements page always did.
   */
  hostError?: boolean;
  /** Load and undo errors; without it the card shows them itself. */
  onError?: (message: string) => void;
  /** "Import undone."; without it the card shows its own toast. */
  onStatus?: (message: string) => void;
  /** Called when an undo starts, so the host can clear its own messages. */
  onUndoStart?: () => void;
  /** Called after an import was undone (the history reloads itself). */
  onUndone?: () => void;
  /** Errors and their clearing from "Show archived file"; without it the card shows them itself. */
  onRevealError?: (message: string | null) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export function StatementImportHistory({
  repos,
  refreshKey = 0,
  hostError = false,
  onError,
  onStatus,
  onUndoStart,
  onUndone,
  onRevealError,
}: StatementImportHistoryProps) {
  const [history, setHistory] = useState<StatementImportSummary[]>([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [confirmUndo, setConfirmUndo] = useState<number | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<number | null>(null);
  const [ownError, setOwnError] = useState<string | null>(null);
  const [ownStatus, setOwnStatus] = useState<string | null>(null);
  const [ownRevealError, setOwnRevealError] = useState<string | null>(null);
  const { notify: notifyTransactionChange } = useAccountChanges();
  const readOnly = useBookReadOnly();

  function reportError(message: string) {
    if (onError !== undefined) onError(message);
    else setOwnError(message);
  }
  // The newest error handler, for loads that started in an earlier render.
  const reportErrorRef = useRef(reportError);
  useEffect(() => {
    reportErrorRef.current = reportError;
  });

  async function reloadHistory() {
    try {
      setHistory(await listStatementImports(repos));
      setHistoryLoaded(true);
    } catch (e) {
      reportError(errorMessage(e));
    }
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const hist = await listStatementImports(repos);
        if (cancelled) return;
        setHistory(hist);
        setHistoryLoaded(true);
      } catch (e) {
        if (!cancelled) reportErrorRef.current(errorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, refreshKey]);

  async function handleUndo(id: number) {
    setConfirmUndo(null);
    setOwnError(null);
    setOwnStatus(null);
    onUndoStart?.();
    try {
      await undoStatementImport(repos, id);
      notifyTransactionChange();
      if (onStatus !== undefined) onStatus("Import undone.");
      else setOwnStatus("Import undone.");
      onUndone?.();
      await reloadHistory();
    } catch (e) {
      reportError(errorMessage(e));
    }
  }

  function reportStatus(message: string) {
    if (onStatus !== undefined) onStatus(message);
    else setOwnStatus(message);
  }

  /**
   * Delete an undone import: its archived file first (unless another import uses the same
   * file), then its row. When the file cannot be deleted the row stays, so a retry is possible;
   * a file that is already gone counts as deleted.
   */
  async function handleDelete(id: number) {
    setConfirmDelete(null);
    setOwnError(null);
    setOwnStatus(null);
    onUndoStart?.();
    try {
      const prep = await prepareUndoneImportDelete(repos, id);
      const keepFile = prep.archivedPath === null || prep.sharedWithOthers;
      if (!keepFile) {
        const [result] = await deleteStatementFiles([prep.archivedPath as string]);
        if (result === undefined || result.status === "error") {
          reportError(
            `Could not delete the archived file: ${result?.message ?? "no answer from the file command"}`,
          );
          return;
        }
      }
      await deleteUndoneStatementImport(repos, id);
      reportStatus(
        prep.archivedPath !== null && prep.sharedWithOthers
          ? "Import deleted. The archived file is kept because another import uses it."
          : "Import deleted.",
      );
      await reloadHistory();
    } catch (e) {
      reportError(errorMessage(e));
    }
  }

  function showRevealError(message: string | null) {
    if (onRevealError !== undefined) onRevealError(message);
    else setOwnRevealError(message);
  }

  async function handleReveal(path: string) {
    showRevealError(null);
    try {
      await revealItemInDir(path);
    } catch (e) {
      showRevealError(`Could not show the archived file: ${errorMessage(e)}`);
    }
  }

  const historyColumns: Array<DataTableColumn<StatementImportSummary>> = [
    { id: "imported", header: "Imported", width: "sm", cell: (h) => h.imported_at.slice(0, 10) },
    { id: "account", header: "Account", width: "md", cell: (h) => h.account_name },
    { id: "file", header: "File", width: "lg", cell: (h) => h.source_file },
    {
      id: "period",
      header: "Period",
      width: "md",
      cell: (h) =>
        h.period_start !== null && h.period_end !== null
          ? `${h.period_start} – ${h.period_end}`
          : "",
    },
    { id: "created", header: "Created", width: "xs", align: "end", cell: (h) => h.created_count },
    { id: "linked", header: "Linked", width: "xs", align: "end", cell: (h) => h.linked_count },
    {
      id: "skipped",
      header: "Skipped",
      width: "xs",
      align: "end",
      cell: (h) => h.ignored_count + h.skipped_count,
    },
    {
      id: "unparsed",
      header: "Not read",
      width: "xs",
      align: "end",
      cell: (h) => h.unparsed_count,
    },
    {
      id: "status",
      header: "Status",
      width: "md",
      cell: (h) => (h.undone_at !== null ? `Undone ${h.undone_at.slice(0, 10)}` : ""),
    },
    {
      id: "format",
      header: "Format",
      width: "sm",
      cell: (h) =>
        h.format === "pdf"
          ? `PDF (${h.extraction_method !== null ? PDF_METHOD_LABELS[h.extraction_method] : "unknown"})`
          : h.format.toUpperCase(),
    },
    {
      id: "archived",
      header: "Archived file",
      width: "md",
      cell: (h) =>
        h.archived_path !== null ? (
          <Button
            size="sm"
            aria-label={`Show archived file ${basename(h.archived_path)}`}
            onClick={() => void handleReveal(h.archived_path as string)}
          >
            Show archived file
          </Button>
        ) : (
          <span title="Not archived">—</span>
        ),
    },
    {
      id: "actions",
      header: "Actions",
      width: "sm",
      cell: (h) =>
        h.undoable ? (
          <Button size="sm" onClick={() => setConfirmUndo(h.id)}>
            Undo
          </Button>
        ) : h.undone_at !== null ? (
          <Button
            size="sm"
            disabled={readOnly}
            aria-label={`Delete undone import ${h.source_file}`}
            onClick={() => setConfirmDelete(h.id)}
          >
            Delete
          </Button>
        ) : null,
    },
  ];

  const undoTarget = history.find((h) => h.id === confirmUndo) ?? null;
  const deleteTarget = history.find((h) => h.id === confirmDelete) ?? null;
  const error = hostError || ownError !== null;

  return (
    <>
      {ownError !== null && (
        <InlineAlert tone="error" onDismiss={() => setOwnError(null)}>
          {ownError}
        </InlineAlert>
      )}
      {ownRevealError !== null && (
        <InlineAlert tone="error" onDismiss={() => setOwnRevealError(null)}>
          {ownRevealError}
        </InlineAlert>
      )}
      {onStatus === undefined && (
        <Toast
          message={ownStatus}
          durationMs={TOAST_DURATION_MS}
          onDismiss={() => setOwnStatus(null)}
        />
      )}

      <Card title="Import history">
        {!historyLoaded && !error ? (
          <Spinner label="Loading import history" />
        ) : (
          <DataTable
            aria-label="Import history"
            className="statements-history"
            columns={historyColumns}
            rows={history}
            getRowId={(h) => String(h.id)}
            emptyState={
              !error && historyLoaded ? (
                <EmptyState
                  title="No statements imported yet."
                  description="Choose a statement file above to import your first one."
                />
              ) : undefined
            }
          />
        )}
      </Card>

      <ConfirmDialog
        open={undoTarget !== null}
        title="Undo import?"
        tone="danger"
        message={
          undoTarget === null
            ? ""
            : `Undo this import? ${undoTarget.created_count} created transaction(s) will be deleted and ${undoTarget.linked_count} linked transaction(s) restored.`
        }
        confirmLabel="Undo import"
        onConfirm={() => void handleUndo(undoTarget?.id ?? 0)}
        onCancel={() => setConfirmUndo(null)}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete undone import?"
        tone="danger"
        message={
          deleteTarget === null
            ? ""
            : deleteTarget.archived_path !== null
              ? `This removes the import from the history and deletes its archived file ${basename(deleteTarget.archived_path)} from the book's statements folder.`
              : "This removes the import from the history. This import has no archived file."
        }
        confirmLabel="Delete import"
        onConfirm={() => void handleDelete(deleteTarget?.id ?? 0)}
        onCancel={() => setConfirmDelete(null)}
      />
    </>
  );
}
