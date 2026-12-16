import { useState } from "react";
import type {
  QuickbooksPlan,
  QuickbooksRowRef,
  QuickbooksSkippedTransaction,
  QuickbooksUnparsed,
} from "../../core";
import { DataTable, Money, Select } from "../../components";
import type { DataTableColumn } from "../../components";
import type { QuickbooksImportState } from "./use-quickbooks-import";

type NewTxn = QuickbooksPlan["new_transactions"][number];
type Duplicate = QuickbooksPlan["possible_duplicates"][number];

/** Lists longer than this start collapsed. */
const OPEN_LIMIT = 10;

const COLUMN_NOTE = /^column ".*" is not imported$/;

function where(source: QuickbooksRowRef): string {
  return source.sheet === null ? source.file : `${source.file} (${source.sheet})`;
}

function isInformation(item: QuickbooksUnparsed): boolean {
  return COLUMN_NOTE.test(item.reason);
}

interface TransactionsReviewProps {
  qb: QuickbooksImportState;
  plan: QuickbooksPlan;
  existingTotals: Record<number, number>;
}

export function TransactionsReview({ qb, plan, existingTotals }: TransactionsReviewProps) {
  const busy = qb.busy !== null;
  const [newOpen, setNewOpen] = useState(plan.new_transactions.length <= OPEN_LIMIT);

  const duplicateColumns: Array<DataTableColumn<Duplicate>> = [
    {
      id: "quickbooks",
      header: "QuickBooks transaction",
      cell: (dup) => (
        <div className="quickbooks-stack quickbooks-stack--tight">
          <span>{dup.txn.date}</span>
          <span className="quickbooks-note">
            {dup.txn.description}
            {dup.txn.check_number ? ` (check ${dup.txn.check_number})` : ""}
          </span>
        </div>
      ),
    },
    {
      id: "amount",
      header: "QuickBooks amount",
      align: "end",
      width: "sm",
      cell: (dup) => <Money cents={dup.txn.total_cents} />,
    },
    {
      id: "existing",
      header: "fin-app transaction",
      cell: (dup) => (
        <div className="quickbooks-stack quickbooks-stack--tight">
          <span>{dup.existing_date}</span>
          <span className="quickbooks-note">
            {dup.existing_memo === null || dup.existing_memo === ""
              ? dup.reason
              : `${dup.existing_memo} — ${dup.reason}`}
            {dup.existing_check_number ? ` (check ${dup.existing_check_number})` : ""}
          </span>
        </div>
      ),
    },
    {
      id: "existing-amount",
      header: "fin-app amount",
      align: "end",
      width: "sm",
      cell: (dup) => {
        const total = existingTotals[dup.existing_transaction_id];
        return total === undefined ? "—" : <Money cents={total} />;
      },
    },
    {
      id: "action",
      header: "Action",
      width: "md",
      cell: (dup) => {
        const linkable = qb.canLink(dup);
        const noteId = `qb-dup-note-${dup.txn.key.replace(/\s+/g, "-")}`;
        return (
          <div className="quickbooks-stack quickbooks-stack--tight">
            <Select
              aria-label={`Action for ${dup.txn.date} ${dup.txn.description}`}
              aria-describedby={linkable ? undefined : noteId}
              disabled={busy}
              value={qb.duplicateActionFor(dup)}
              onChange={(event) =>
                qb.setDuplicateAction(dup.txn.key, event.currentTarget.value as "import" | "link")
              }
            >
              {linkable && <option value="link">Link to existing</option>}
              <option value="import">Import as new</option>
            </Select>
            {!linkable && (
              <span id={noteId} className="quickbooks-note">
                Its fin-app transaction is not on the accounts you chose, so it can only be
                imported.
              </span>
            )}
          </div>
        );
      },
    },
  ];

  const newColumns: Array<DataTableColumn<NewTxn>> = [
    { id: "date", header: "Date", width: "sm", cell: (txn) => txn.date },
    { id: "description", header: "Transaction", cell: (txn) => txn.description },
    { id: "check_number", header: "Check #", width: "sm", cell: (txn) => txn.check_number ?? "" },
    {
      id: "amount",
      header: "Amount",
      align: "end",
      width: "sm",
      cell: (txn) => <Money cents={txn.total_cents} />,
    },
  ];

  const skippedColumns: Array<DataTableColumn<QuickbooksSkippedTransaction>> = [
    { id: "date", header: "Date", width: "sm", cell: (item) => item.date ?? "—" },
    { id: "description", header: "Transaction", cell: (item) => item.description },
    { id: "reason", header: "Reason", cell: (item) => item.reason },
    {
      id: "source",
      header: "Source",
      cell: (item) => `${where(item.source)}, row ${item.source.row}`,
    },
  ];

  const unparsedColumns: Array<DataTableColumn<QuickbooksUnparsed>> = [
    { id: "file", header: "File", cell: (item) => item.source.file },
    { id: "sheet", header: "Sheet", width: "sm", cell: (item) => item.source.sheet ?? "—" },
    { id: "row", header: "Row", width: "xs", align: "end", cell: (item) => item.source.row },
    {
      id: "text",
      header: "Text",
      cell: (item) => <span className="quickbooks-raw">{item.text}</span>,
    },
    {
      id: "reason",
      header: "Reason",
      cell: (item) =>
        isInformation(item) ? (
          <span>
            <span className="quickbooks-tag">Information</span> {item.reason}
          </span>
        ) : (
          <span>
            <span className="quickbooks-tag quickbooks-tag--warning">Not imported</span>{" "}
            {item.reason}
          </span>
        ),
    },
  ];

  const infoCount = plan.unparsed.filter(isInformation).length;
  const skippedIds = new Map(plan.not_importable.map((item, index) => [item, `qb-skip-${index}`]));
  const unparsedIds = new Map(plan.unparsed.map((item, index) => [item, `qb-unparsed-${index}`]));

  return (
    <div className="quickbooks-stack">
      {plan.possible_duplicates.length > 0 && (
        <details className="quickbooks-details" open>
          <summary>{`Possible duplicates (${plan.possible_duplicates.length})`}</summary>
          <p className="quickbooks-note">
            These look like transactions already in fin-app. Link keeps the fin-app transaction and
            records the match; Import adds the QuickBooks one as well.
          </p>
          <DataTable
            aria-label="Possible duplicates"
            columns={duplicateColumns}
            rows={plan.possible_duplicates}
            getRowId={(dup) => `qb-dup-${dup.txn.key}`}
          />
        </details>
      )}

      {plan.new_transactions.length > 0 && (
        <details
          className="quickbooks-details"
          open={newOpen}
          onToggle={(event) => setNewOpen(event.currentTarget.open)}
        >
          <summary>{`New transactions (${plan.new_transactions.length})`}</summary>
          {newOpen && (
            <DataTable
              aria-label="New transactions"
              columns={newColumns}
              rows={plan.new_transactions}
              getRowId={(txn) => `qb-new-${txn.key}`}
            />
          )}
        </details>
      )}

      {plan.not_importable.length > 0 && (
        <details className="quickbooks-details" open={plan.not_importable.length <= OPEN_LIMIT}>
          <summary>{`Not importable (${plan.not_importable.length})`}</summary>
          <DataTable
            aria-label="Not importable transactions"
            columns={skippedColumns}
            rows={plan.not_importable}
            getRowId={(item) => skippedIds.get(item) ?? "qb-skip"}
          />
        </details>
      )}

      {plan.unparsed.length > 0 && (
        <details className="quickbooks-details" open={plan.unparsed.length <= OPEN_LIMIT}>
          <summary>{`Lines not imported (${plan.unparsed.length})`}</summary>
          {infoCount > 0 && (
            <p className="quickbooks-note">
              Lines marked Information are columns fin-app does not use; the rest of those rows was
              read.
            </p>
          )}
          <DataTable
            aria-label="Lines not imported"
            columns={unparsedColumns}
            rows={plan.unparsed}
            getRowId={(item) => unparsedIds.get(item) ?? "qb-unparsed"}
          />
        </details>
      )}
    </div>
  );
}
