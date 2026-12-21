/** Holding detail: open lots and the holding's transactions, with Edit (Buy) and Delete. */
import { useEffect, useState } from "react";
import { Button, Card, ConfirmDialog, Money } from "../../components";
import {
  deleteInvestmentTransaction,
  getRegister,
  type Commodity,
  type LedgerAccount,
  type RegisterRow,
  type Repositories,
} from "../../core";
import { buyParts, errorText } from "./data";
import { formatScaled } from "./decimal";

export interface HoldingDetailProps {
  repos: Repositories;
  holdingAccountId: number;
  commodity: Commodity;
  name: string;
  /** Changes whenever the portfolio reloads. */
  refreshKey: number;
  onEdit: (transactionId: number) => void;
  onChanged: (message: string) => void;
  onClose: () => void;
}

interface LotRow {
  id: number;
  openDate: string;
  open: number;
  basisCents: number;
}

interface TxRow {
  row: RegisterRow;
  kind: "Buy" | "Sell" | "Other";
}

export function HoldingDetail({
  repos,
  holdingAccountId,
  commodity,
  name,
  refreshKey,
  onEdit,
  onChanged,
  onClose,
}: HoldingDetailProps) {
  const [lots, setLots] = useState<LotRow[] | null>(null);
  const [txs, setTxs] = useState<TxRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<RegisterRow | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const out: LotRow[] = [];
        for (const lot of await repos.lots.listOpenByAccount(holdingAccountId)) {
          const assignments = await repos.lots.listAssignmentsByLot(lot.id);
          const closedQty = assignments.reduce((s, a) => s + a.quantity, 0);
          const closedCost = assignments.reduce((s, a) => s + a.cost_cents, 0);
          if (lot.quantity - closedQty <= 0) continue;
          out.push({
            id: lot.id,
            openDate: lot.open_date,
            open: lot.quantity - closedQty,
            basisCents: lot.cost_cents - closedCost,
          });
        }
        const accounts: LedgerAccount[] = await repos.ledger.listAccounts();
        const rows = await getRegister(repos.ledger, holdingAccountId);
        if (cancelled) return;
        setLots(out);
        setTxs(
          rows.map((row) => ({
            row,
            kind:
              buyParts(row.transaction, accounts) !== null
                ? "Buy"
                : (row.quantity ?? 0) < 0
                  ? "Sell"
                  : "Other",
          })),
        );
      } catch (e) {
        if (!cancelled) setError(errorText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, holdingAccountId, refreshKey]);

  async function remove(row: RegisterRow) {
    setConfirm(null);
    setError(null);
    try {
      await deleteInvestmentTransaction(repos, row.transaction_id, { expected: row.transaction });
      onChanged("Transaction deleted.");
    } catch (e) {
      setError(errorText(e));
    }
  }

  const qs = commodity.quantity_scale;
  return (
    <Card
      title={`${name} details`}
      actions={
        <Button size="sm" variant="secondary" onClick={onClose}>
          Close details
        </Button>
      }
    >
      <section className="investments-detail" aria-label={`${name} details`}>
        {error !== null && (
          <p className="investments-error" role="alert">
            {error}
          </p>
        )}
        <h3>Open lots</h3>
        <table className="investments-table" aria-label="Open lots">
          <thead>
            <tr>
              <th scope="col">Opened</th>
              <th scope="col" className="investments-num">
                Quantity
              </th>
              <th scope="col" className="investments-num">
                Adjusted basis
              </th>
            </tr>
          </thead>
          <tbody>
            {lots?.length === 0 && (
              <tr>
                <td colSpan={3}>No open lots.</td>
              </tr>
            )}
            {lots?.map((lot) => (
              <tr key={lot.id}>
                <td>{lot.openDate}</td>
                <td className="investments-num">{formatScaled(lot.open, qs)}</td>
                <td className="investments-num">
                  <Money cents={lot.basisCents} tone="none" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <h3>Transactions</h3>
        <table className="investments-table" aria-label="Holding transactions">
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col">Kind</th>
              <th scope="col">Memo</th>
              <th scope="col" className="investments-num">
                Shares
              </th>
              <th scope="col" className="investments-num">
                Amount
              </th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {txs.map(({ row, kind }) => (
              <tr key={row.transaction_id}>
                <td>{row.date}</td>
                <td>{kind}</td>
                <td>{row.memo ?? ""}</td>
                <td className="investments-num">{formatScaled(row.quantity ?? 0, qs)}</td>
                <td className="investments-num">
                  <Money cents={row.amount_cents} tone="none" />
                </td>
                <td className="investments-actions">
                  {kind === "Buy" ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => onEdit(row.transaction_id)}
                    >
                      Edit
                    </Button>
                  ) : (
                    <span className="investments-note">Delete and record again to change</span>
                  )}
                  <Button size="sm" variant="danger" onClick={() => setConfirm(row)}>
                    Delete
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <ConfirmDialog
        open={confirm !== null}
        title="Delete transaction"
        message={`Delete the ${confirm?.date ?? ""} transaction? Its lots are rebuilt.`}
        confirmLabel="Delete"
        tone="danger"
        onConfirm={() => confirm !== null && void remove(confirm)}
        onCancel={() => setConfirm(null)}
      />
    </Card>
  );
}
