import { useMemo } from "react";
import { ArrowLeft } from "lucide-react";
import type { GnucashAccount, GnucashImportFieldDiff, GnucashImportPlan } from "../../core";
import {
  Button,
  Card,
  DataTable,
  DateInput,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  Select,
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../../components";
import type { DataTableColumn } from "../../components";
import { AccountTree } from "./AccountTree";
import { BlockingPanel } from "./BlockingPanel";
import { buildAccountTree, eligibleImportAccounts, formatDiffValue } from "./model";
import type { ImportState } from "./use-import";

type NewRow = GnucashImportPlan["new"][number];
type UpdatedRow = GnucashImportPlan["updated"][number];
type MergeRow = GnucashImportPlan["mergeCandidates"][number];
type UnmappableRow = GnucashImportPlan["unmappable"][number];
type UnreadableRow = GnucashImportPlan["unreadable"][number];

interface ImportTabProps {
  imp: ImportState;
  gnucashAccounts: GnucashAccount[];
  blocked: boolean;
  blockingReason: string;
  onRelink: () => void;
}

function toggled(current: Set<string>, guid: string, on: boolean): Set<string> {
  const next = new Set(current);
  if (on) next.add(guid);
  else next.delete(guid);
  return next;
}

function DiffList({ diffs }: { diffs: GnucashImportFieldDiff[] }) {
  return (
    <ul className="gnucash-list">
      {diffs.map((diff) => (
        <li key={`${diff.field}-${String(diff.existing)}-${String(diff.incoming)}`}>
          {`${diff.field}: ${formatDiffValue(diff.field, diff.existing)} → ${formatDiffValue(diff.field, diff.incoming)}`}
        </li>
      ))}
    </ul>
  );
}

function ImportSetup({
  imp,
  gnucashAccounts,
}: {
  imp: ImportState;
  gnucashAccounts: GnucashAccount[];
}) {
  const tree = useMemo(
    () => buildAccountTree(eligibleImportAccounts(gnucashAccounts)),
    [gnucashAccounts],
  );
  return (
    <div className="gnucash-stack">
      <p className="gnucash-note">
        Select GnuCash accounts and a date window, then plan the import.
      </p>
      {imp.importError !== null && (
        <InlineAlert tone="error" onDismiss={imp.clearImportError}>
          {imp.importError}
        </InlineAlert>
      )}
      <Card title="Date window">
        <div className="gnucash-dates">
          <Field label="From">
            {(props) => (
              <DateInput
                {...props}
                aria-label="Import from date"
                value={imp.importFrom}
                onChange={imp.setImportFrom}
              />
            )}
          </Field>
          <Field label="To">
            {(props) => (
              <DateInput
                {...props}
                aria-label="Import to date"
                value={imp.importTo}
                onChange={imp.setImportTo}
              />
            )}
          </Field>
        </div>
      </Card>
      <Card title="Import accounts">
        {tree.length === 0 ? (
          <EmptyState
            title="No eligible GnuCash accounts loaded."
            description="Only bank, cash, credit and liability accounts that are not placeholders can be imported."
          />
        ) : (
          <AccountTree
            nodes={tree}
            ariaLabel="Import accounts"
            selection={{ guids: imp.importAccountGuids, onToggle: imp.toggleImportAccount }}
          />
        )}
      </Card>
      <div className="gnucash-actions">
        <Button
          variant="primary"
          disabled={imp.importLoading || imp.importAccountGuids.length === 0}
          onClick={() => void imp.planImport()}
        >
          {imp.importLoading ? "Planning import…" : "Plan import"}
        </Button>
      </div>
    </div>
  );
}

function ApprovalButtons({
  noun,
  guid,
  approved,
  onSet,
}: {
  noun: string;
  guid: string;
  approved: boolean;
  onSet: (approved: boolean) => void;
}) {
  return (
    <div className="gnucash-actions">
      <Button
        size="sm"
        variant={approved ? "primary" : "secondary"}
        aria-pressed={approved}
        aria-label={`Approve ${noun} ${guid}`}
        onClick={() => onSet(true)}
      >
        Approve
      </Button>
      <Button size="sm" aria-label={`Reject ${noun} ${guid}`} onClick={() => onSet(false)}>
        Reject
      </Button>
    </div>
  );
}

function ImportReview({ imp, plan }: { imp: ImportState; plan: GnucashImportPlan }) {
  const {
    approvedNew,
    setApprovedNew,
    approvedUpdates,
    setApprovedUpdates,
    approvedMerges,
    setApprovedMerges,
    confirmedPayeeIds,
    setConfirmedPayeeIds,
    payees,
    importCommitting,
  } = imp;

  const payeeChoicesNeeded = plan.new.filter(
    (row) =>
      row.payeeCreateSuggestion !== undefined && confirmedPayeeIds[row.txnGuid] === undefined,
  );
  const empty =
    plan.new.length === 0 &&
    plan.updated.length === 0 &&
    plan.mergeCandidates.length === 0 &&
    plan.unmappable.length === 0 &&
    plan.unreadable.length === 0;

  const newColumns: Array<DataTableColumn<NewRow>> = [
    {
      id: "approve",
      header: "Approve",
      width: "xs",
      cell: (row) => (
        <input
          type="checkbox"
          className="gnucash-approve-checkbox"
          aria-label={`Approve new transaction ${row.txnGuid}`}
          checked={approvedNew.has(row.txnGuid)}
          onChange={(event) => {
            const checked = event.currentTarget.checked;
            setApprovedNew((current) => toggled(current, row.txnGuid, checked));
          }}
        />
      ),
    },
    { id: "date", header: "Date", width: "sm", cell: (row) => row.date },
    {
      id: "amount",
      header: "Amount",
      align: "end",
      width: "sm",
      cell: (row) => <Money cents={row.amount_cents} />,
    },
    { id: "memo", header: "Memo", cell: (row) => row.memo },
    {
      id: "payee",
      header: "Payee",
      cell: (row) => {
        const suggestion = row.payeeCreateSuggestion;
        if (suggestion === undefined) return <span className="gnucash-note">Existing payee</span>;
        return (
          <div className="gnucash-actions">
            <span>{`Suggested: ${suggestion}`}</span>
            <Button
              size="sm"
              disabled={importCommitting}
              aria-label={`Create payee ${suggestion}`}
              onClick={() => void imp.confirmCreatePayee(row.txnGuid, suggestion)}
            >
              Create payee
            </Button>
            <Select
              aria-label={`Existing payee for ${row.txnGuid}`}
              value={confirmedPayeeIds[row.txnGuid]?.toString() ?? ""}
              onChange={(event) => {
                const id = Number.parseInt(event.currentTarget.value, 10);
                if (Number.isInteger(id)) {
                  setConfirmedPayeeIds((current) => ({ ...current, [row.txnGuid]: id }));
                }
              }}
            >
              <option value="">Use existing payee…</option>
              {payees.map((payee) => (
                <option key={payee.id} value={String(payee.id)}>
                  {payee.name}
                </option>
              ))}
            </Select>
          </div>
        );
      },
    },
  ];

  const updatedColumns: Array<DataTableColumn<UpdatedRow>> = [
    {
      id: "decision",
      header: "Decision",
      width: "md",
      cell: (row) => (
        <ApprovalButtons
          noun="update"
          guid={row.txnGuid}
          approved={approvedUpdates.has(row.txnGuid)}
          onSet={(on) => setApprovedUpdates((current) => toggled(current, row.txnGuid, on))}
        />
      ),
    },
    { id: "payment", header: "Payment", width: "sm", cell: (row) => `#${row.paymentId}` },
    { id: "changes", header: "Changes", cell: (row) => <DiffList diffs={row.diffs} /> },
  ];

  const mergeColumns: Array<DataTableColumn<MergeRow>> = [
    {
      id: "decision",
      header: "Decision",
      width: "md",
      cell: (row) => (
        <ApprovalButtons
          noun="merge"
          guid={row.txnGuid}
          approved={approvedMerges.has(row.txnGuid)}
          onSet={(on) => setApprovedMerges((current) => toggled(current, row.txnGuid, on))}
        />
      ),
    },
    { id: "payment", header: "Payment", width: "sm", cell: (row) => `#${row.paymentId}` },
    { id: "guid", header: "Txn GUID", cell: (row) => row.txnGuid },
  ];

  const unmappableColumns: Array<DataTableColumn<UnmappableRow>> = [
    { id: "guid", header: "Txn GUID", cell: (row) => row.txnGuid },
    { id: "reason", header: "Reason", cell: (row) => row.reason },
  ];

  const unreadableColumns: Array<DataTableColumn<UnreadableRow>> = [
    { id: "guid", header: "Txn GUID", cell: (row) => row.error.txn_guid },
    { id: "reason", header: "Reason", cell: (row) => row.error.reason },
  ];

  return (
    <div className="gnucash-stack">
      {imp.importError !== null && (
        <InlineAlert tone="error" onDismiss={imp.clearImportError}>
          {imp.importError}
        </InlineAlert>
      )}
      <Toast
        message={imp.importStatus}
        durationMs={TOAST_LONG_DURATION_MS}
        onDismiss={imp.clearImportStatus}
      />
      {empty && (
        <EmptyState
          title="Nothing to review"
          description="The selected accounts and dates have no new or changed transactions. Go back to widen the window."
        />
      )}

      {plan.new.length > 0 && (
        <Card title={`New (${plan.new.length})`}>
          <DataTable
            aria-label="New transactions"
            columns={newColumns}
            rows={plan.new}
            getRowId={(row) => `import-new-${row.txnGuid}`}
          />
        </Card>
      )}
      {plan.updated.length > 0 && (
        <Card title={`Updated (${plan.updated.length})`}>
          <DataTable
            aria-label="Updated payments"
            columns={updatedColumns}
            rows={plan.updated}
            getRowId={(row) => `import-updated-${row.txnGuid}`}
          />
        </Card>
      )}
      {plan.mergeCandidates.length > 0 && (
        <Card title={`Merge candidates (${plan.mergeCandidates.length})`}>
          <DataTable
            aria-label="Merge candidates"
            columns={mergeColumns}
            rows={plan.mergeCandidates}
            getRowId={(row) => `import-merge-${row.txnGuid}`}
          />
        </Card>
      )}
      {plan.unmappable.length > 0 && (
        <Card title={`Unmappable (${plan.unmappable.length})`}>
          <DataTable
            aria-label="Unmappable transactions"
            columns={unmappableColumns}
            rows={plan.unmappable}
            getRowId={(row) => `import-unmappable-${row.txnGuid}`}
          />
        </Card>
      )}
      {plan.unreadable.length > 0 && (
        <Card title={`Unreadable (${plan.unreadable.length})`}>
          <DataTable
            aria-label="Unreadable transactions"
            columns={unreadableColumns}
            rows={plan.unreadable}
            getRowId={(row) => `import-unreadable-${row.error.txn_guid}`}
          />
        </Card>
      )}

      {payeeChoicesNeeded.length > 0 && (
        <InlineAlert tone="warning">
          {`Confirm or select a payee for ${payeeChoicesNeeded.length} new row(s) before commit.`}
        </InlineAlert>
      )}

      <div className="gnucash-actions">
        <Button
          icon={<ArrowLeft size={16} />}
          disabled={importCommitting}
          onClick={() => imp.setImportStep("setup")}
        >
          Back
        </Button>
        <Button
          variant="primary"
          disabled={
            importCommitting ||
            payeeChoicesNeeded.some(
              (row) => approvedNew.has(row.txnGuid) && confirmedPayeeIds[row.txnGuid] === undefined,
            )
          }
          onClick={() => void imp.commitImport()}
        >
          {importCommitting ? "Committing…" : "Commit import"}
        </Button>
      </div>
    </div>
  );
}

export function ImportTab({
  imp,
  gnucashAccounts,
  blocked,
  blockingReason,
  onRelink,
}: ImportTabProps) {
  if (blocked) return <BlockingPanel reason={blockingReason} onRelink={onRelink} />;
  if (imp.importStep === "setup")
    return <ImportSetup imp={imp} gnucashAccounts={gnucashAccounts} />;
  if (!imp.importPlan) {
    return <EmptyState title="No import plan loaded." />;
  }
  return <ImportReview imp={imp} plan={imp.importPlan} />;
}
