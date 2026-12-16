import { useEffect, useId, useState, type JSX } from "react";
import { Button, Dialog, InlineAlert } from "../../components";
import {
  balanceAsOf,
  closeAccount,
  formatLocalIsoDate,
  naturalBalance,
  type ClosingNoun,
  type LedgerAccount,
  type Repositories,
} from "../../core";
import { formatCents } from "../../ui-format";
import { toUiErrorMessage } from "./account-utils";

export interface CloseAccountDialogProps {
  repos: Repositories;
  /** Mount the dialog only while it is open. */
  account: LedgerAccount;
  /** Called after the account was closed. */
  onClosed: (account: LedgerAccount) => void;
  onCancel: () => void;
  /** When given, a failure is handed to the page (which closes the dialog) instead of shown here. */
  onError?: (message: string) => void;
  /** Entities closes categories; the wording follows. Default "account". */
  noun?: ClosingNoun;
}

/** The one confirmation every "Close account" action uses. */
export function CloseAccountDialog({
  repos,
  account,
  onClosed,
  onCancel,
  onError,
  noun = "account",
}: CloseAccountDialogProps): JSX.Element {
  const messageId = useId();
  const [balance, setBalance] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    balanceAsOf(repos.ledger, account.id, formatLocalIsoDate(new Date()), {
      includeDescendants: true,
    }).then(
      (raw) => {
        if (!cancelled) setBalance(naturalBalance(account.type, raw));
      },
      () => {
        // The balance note is optional; closing does not depend on it.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [repos, account.id, account.type]);

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await closeAccount(repos, account.id, noun);
      onClosed({ ...account, archived: true });
    } catch (e) {
      const message = toUiErrorMessage(e);
      if (onError !== undefined) onError(message);
      else setError(message);
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title={`Close ${noun}`}
      onClose={() => {
        if (!busy) onCancel();
      }}
      describedBy={messageId}
      footer={
        <>
          <Button variant="secondary" onClick={onCancel} disabled={busy}>
            Keep open
          </Button>
          <Button variant="danger" onClick={() => void confirm()} loading={busy}>
            {`Close ${noun}`}
          </Button>
        </>
      }
    >
      <div id={messageId} className="close-account-message">
        <p>
          Close {account.name}? It is hidden from lists, keeps its history, still counts in reports,
          and can be reopened.
        </p>
        {balance !== null && balance !== 0 ? (
          <p>Its balance today is {formatCents(balance)}. That balance stays in the totals.</p>
        ) : null}
      </div>
      {error !== null ? <InlineAlert tone="error">{error}</InlineAlert> : null}
    </Dialog>
  );
}
