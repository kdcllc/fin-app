/** What the workbook Import page shows: the workbook card, the tables and the sticky action bar. */
import { Fragment } from "react";
import {
  Button,
  Card,
  DataTable,
  EmptyState,
  InlineAlert,
  Money,
  PageHeader,
  Spinner,
  StatusBar,
  Toast,
  TOAST_LONG_DURATION_MS,
  type DataTableColumn,
} from "../../components";
import type {
  ImportCommitProgress,
  ImportLogEntry,
  ImportReviewRow,
  PayeeProposal,
} from "../../core";
import { HelpLink } from "../../help";
import { WizardSteps } from "./WizardSteps";
import {
  COMMIT_STAGE_STEP,
  COMMIT_STAGE_STEP_MAX,
  commitStageLabel,
  type UnparsedReviewCell,
  type WizardStep,
} from "./model";

export interface ImportReviewViewProps {
  embedded: boolean;
  step: WizardStep;
  error: string | null;
  onDismissError: () => void;
  checkError: string | null;
  onDismissCheckError: () => void;
  statusMessage: string | null;
  onDismissStatus: () => void;
  archiveNote: { tone: "success" | "warning"; text: string } | null;
  onDismissArchiveNote: () => void;
  loading: boolean;
  committing: boolean;
  /** Any of reading, committing or waiting for the duplicate check before a commit. */
  busyOrWaiting: boolean;
  checking: boolean;
  commitProgress: ImportCommitProgress | null;
  filePath: string | null;
  previousImport: ImportLogEntry | null;
  workbookWarnings: string[];
  unparsedCells: UnparsedReviewCell[];
  unparsedColumns: Array<DataTableColumn<UnparsedReviewCell>>;
  rows: ImportReviewRow[];
  rowColumns: Array<DataTableColumn<ImportReviewRow>>;
  totalCents: number;
  payeeProposals: PayeeProposal[];
  commitDisabled: boolean;
  commitReasons: string[];
  commitReasonId: string;
  /** Possible duplicates still waiting for a keep or skip decision. */
  undecidedDuplicates: number;
  onChooseWorkbook: () => void;
  onCheckDuplicates: () => void;
  onSkipAllDuplicates: () => void;
  onCommit: () => void;
}

export function ImportReviewView(p: ImportReviewViewProps) {
  const busy = p.loading || p.committing;
  return (
    <section className={p.embedded ? "import-page" : "page import-page"}>
      {!p.embedded && (
        <>
          <PageHeader
            title="Import"
            subtitle="Pick a workbook, review parsed rows, resolve issues, then commit atomically."
            actions={<HelpLink topic="import-spreadsheet" />}
          />

          <WizardSteps
            current={p.step}
            steps={[
              { id: "pick", label: "Choose file" },
              { id: "review", label: "Review" },
              { id: "done", label: "Result" },
            ]}
          />
        </>
      )}

      {p.error !== null && (
        <InlineAlert tone="error" onDismiss={p.onDismissError}>
          {p.error}
        </InlineAlert>
      )}
      {p.checkError !== null && (
        <InlineAlert tone="error" onDismiss={p.onDismissCheckError}>
          {p.checkError}
        </InlineAlert>
      )}
      <Toast
        message={p.statusMessage}
        durationMs={TOAST_LONG_DURATION_MS}
        onDismiss={p.onDismissStatus}
      />
      <Toast
        message={p.archiveNote?.tone === "success" ? p.archiveNote.text : null}
        durationMs={TOAST_LONG_DURATION_MS}
        onDismiss={p.onDismissArchiveNote}
      />
      {p.archiveNote !== null && p.archiveNote.tone !== "success" && (
        <InlineAlert tone={p.archiveNote.tone}>{p.archiveNote.text}</InlineAlert>
      )}

      <Card title="Workbook">
        {!p.embedded && (
          <div className="import-actions">
            <Button
              variant={p.step === "review" ? "secondary" : "primary"}
              disabled={p.busyOrWaiting}
              onClick={p.onChooseWorkbook}
            >
              {p.loading ? "Loading workbook…" : "Choose workbook"}
            </Button>
          </div>
        )}

        {p.committing && p.commitProgress !== null && (
          <div className="import-commit-progress" role="status">
            {COMMIT_STAGE_STEP[p.commitProgress.stage] === null ? (
              <progress aria-label="Commit progress" />
            ) : (
              <progress
                aria-label="Commit progress"
                value={COMMIT_STAGE_STEP[p.commitProgress.stage] ?? 0}
                max={COMMIT_STAGE_STEP_MAX}
              />
            )}
            <span>{commitStageLabel(p.commitProgress)}</span>
          </div>
        )}

        {p.filePath && (
          <p className="import-file">
            Workbook: <code>{p.filePath}</code>
          </p>
        )}
      </Card>

      {p.previousImport !== null && (
        <InlineAlert tone="warning">
          Warning: this exact workbook file hash was imported before (import #{p.previousImport.id}{" "}
          at {p.previousImport.imported_at} from {p.previousImport.source_file}).
        </InlineAlert>
      )}

      {p.workbookWarnings.map((warning) => (
        <InlineAlert key={warning} tone="warning">
          Workbook warning: {warning}
        </InlineAlert>
      ))}

      {p.unparsedCells.length > 0 && (
        <Card title="Unparsed cells" className="import-unparsed">
          <DataTable
            aria-label="Unparsed cells"
            columns={p.unparsedColumns}
            rows={p.unparsedCells}
            getRowId={(cell) => cell.id}
          />
        </Card>
      )}

      <Card title="Editable payment rows">
        {p.rows.length > 0 && (
          <StatusBar
            items={[
              { id: "rows", label: "Rows", value: p.rows.length },
              { id: "total", label: "Total", value: <Money cents={p.totalCents} /> },
            ]}
          />
        )}
        <DataTable
          aria-label="Payment rows"
          columns={p.rowColumns}
          rows={p.rows}
          getRowId={(row) => row.id}
          zebra
          emptyState={
            !p.loading && p.error === null ? (
              <EmptyState title="No parsed rows yet. Pick a workbook to begin." />
            ) : undefined
          }
        />
      </Card>

      {p.payeeProposals.length > 0 && (
        <Card title="Payee normalization preview">
          <ul className="import-payee-proposals">
            {p.payeeProposals.map((proposal) => (
              <li key={proposal.payee}>
                <strong>{proposal.payee}</strong> ({proposal.labels.length} label variant(s))
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="import-actions import-actions--bar">
        {p.step === "review" && (
          <Button disabled={p.busyOrWaiting} onClick={p.onCheckDuplicates}>
            Refresh duplicate check
          </Button>
        )}
        {p.undecidedDuplicates > 0 && (
          <Button disabled={p.busyOrWaiting} onClick={p.onSkipAllDuplicates}>
            Skip all possible duplicates
          </Button>
        )}
        <Button
          variant="primary"
          disabled={p.commitDisabled}
          aria-describedby={p.commitReasonId}
          onClick={p.onCommit}
        >
          {p.committing ? "Committing…" : "Commit import"}
        </Button>
        <span id={p.commitReasonId} role="status" className="ui-action-reason import-reason">
          {p.commitReasons.map((reason, i) => (
            <Fragment key={reason}>
              {i > 0 && " "}
              <span className="import-reason__line">{reason}</span>
            </Fragment>
          ))}
        </span>
        {p.checking && <span role="status">Checking for duplicates…</span>}
        {busy && <Spinner label={p.loading ? "Loading workbook" : "Committing import"} />}
      </div>
    </section>
  );
}
