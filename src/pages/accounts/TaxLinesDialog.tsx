import { Button, DataTable, Dialog, EmptyState, InlineAlert } from "../../components";
import type { LedgerAccount, TaxLine } from "../../core";
import { accountPath, taxLineShortLabel } from "./account-utils";

export interface TaxLineRow {
  account: LedgerAccount;
  taxLine: TaxLine;
  inheritedFrom: string | null;
}

export interface TaxLinesDialogProps {
  rows: TaxLineRow[];
  accountsById: Map<number, LedgerAccount>;
  unavailable: string | null;
  onClose: () => void;
}

/** Read-only summary of which accounts carry a tax line; editing happens in the account form. */
export function TaxLinesDialog({ rows, accountsById, unavailable, onClose }: TaxLinesDialogProps) {
  return (
    <Dialog
      open
      title="Tax lines"
      onClose={onClose}
      footer={<Button onClick={onClose}>Close</Button>}
    >
      {unavailable !== null ? (
        <InlineAlert tone="error">Tax lines are unavailable: {unavailable}</InlineAlert>
      ) : rows.length === 0 ? (
        <EmptyState
          title="No accounts have a tax line"
          description="Choose a tax line when you add or edit an account."
        />
      ) : (
        <DataTable<TaxLineRow>
          aria-label="Accounts with tax lines"
          rows={rows}
          getRowId={(r) => String(r.account.id)}
          columns={[
            {
              id: "account",
              header: "Account",
              cell: (r) => accountPath(r.account, accountsById),
            },
            {
              id: "line",
              header: "Tax line",
              cell: (r) => `${taxLineShortLabel(r.taxLine)} — ${r.taxLine.label}`,
            },
            {
              id: "source",
              header: "Source",
              cell: (r) => (r.inheritedFrom === null ? "Own" : `Inherited from ${r.inheritedFrom}`),
            },
          ]}
        />
      )}
    </Dialog>
  );
}
