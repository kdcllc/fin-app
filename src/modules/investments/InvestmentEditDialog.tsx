/**
 * Edit an investment transaction: a Buy opens the Edit Buy dialog; other kinds explain that
 * they are deleted and recorded again (editing every kind comes later).
 */
import { useEffect, useState } from "react";
import { Button, Dialog } from "../../components";
import type { LedgerAccount, Repositories, Transaction } from "../../core";
import { BuyDialog } from "./BuyDialog";
import { buyParts, errorText } from "./data";

export interface InvestmentEditDialogProps {
  repos: Repositories;
  transactionId: number;
  onClose: () => void;
  onSaved: (message: string) => void;
}

export function InvestmentEditDialog({
  repos,
  transactionId,
  onClose,
  onSaved,
}: InvestmentEditDialogProps) {
  const [loaded, setLoaded] = useState<{ tx: Transaction; accounts: LedgerAccount[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [tx, accounts] = await Promise.all([
          repos.ledger.getTransaction(transactionId),
          repos.ledger.listAccounts(),
        ]);
        if (cancelled) return;
        if (tx === null) setError("This transaction no longer exists.");
        else setLoaded({ tx, accounts });
      } catch (e) {
        if (!cancelled) setError(errorText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, transactionId]);

  if (loaded !== null && buyParts(loaded.tx, loaded.accounts) !== null) {
    return <BuyDialog repos={repos} editing={loaded.tx} onClose={onClose} onSaved={onSaved} />;
  }
  if (loaded === null && error === null) return null;
  return (
    <Dialog
      open
      title="Edit investment transaction"
      onClose={onClose}
      footer={
        <Button variant="primary" onClick={onClose}>
          Close
        </Button>
      }
    >
      <p className="investments-note">
        {error ??
          "Only Buy transactions can be edited for now. To change this one, delete it and record it again."}
      </p>
    </Dialog>
  );
}
