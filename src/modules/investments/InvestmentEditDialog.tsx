/**
 * Edit an investment transaction of any kind: reads it back with `investmentInputOf` and
 * opens the matching dialog prefilled; every dialog saves through
 * `replaceInvestmentTransaction`.
 */
import { useEffect, useState } from "react";
import { Button, Dialog } from "../../components";
import {
  investmentInputOf,
  type InvestmentEntry,
  type Repositories,
  type Transaction,
} from "../../core";
import { ActivityDialog } from "./ActivityDialog";
import { BuyDialog } from "./BuyDialog";
import { SellDialog } from "./SellDialog";
import { errorText } from "./data";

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
  const [loaded, setLoaded] = useState<{ tx: Transaction; entry: InvestmentEntry } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const tx = await repos.ledger.getTransaction(transactionId);
        if (tx === null) throw new Error("This transaction no longer exists.");
        const entry = await investmentInputOf(repos, transactionId);
        if (!cancelled) setLoaded({ tx, entry });
      } catch (e) {
        if (!cancelled) setError(errorText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, transactionId]);

  if (loaded !== null) {
    const { tx, entry } = loaded;
    if (entry.kind === "buy") {
      return <BuyDialog repos={repos} editing={tx} onClose={onClose} onSaved={onSaved} />;
    }
    if (entry.kind === "sell") {
      return (
        <SellDialog
          repos={repos}
          editing={{ transaction: tx, input: entry.input }}
          onClose={onClose}
          onSaved={onSaved}
        />
      );
    }
    return (
      <ActivityDialog
        repos={repos}
        kind={entry.kind}
        editing={{ transaction: tx, entry }}
        onClose={onClose}
        onSaved={onSaved}
      />
    );
  }
  if (error === null) return null;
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
      <p className="investments-note">{error}</p>
    </Dialog>
  );
}
