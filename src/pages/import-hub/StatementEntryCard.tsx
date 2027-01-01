/**
 * The Import page's first card: a bank or card statement. Asks for the account, then offers
 * "Import transactions" (the statement importer) or "Store statement only" (the account's
 * statements panel). No SQL here; accounts come from `repos.ledger`.
 */
import { useEffect, useId, useState } from "react";
import { ActionReason, Button, Card, Field, Select } from "../../components";
import type { Repositories } from "../../core";
import { isStatementAccount } from "./statement-helpers";

export interface StatementAccountChoice {
  id: number;
  name: string;
}

export interface StatementEntryCardProps {
  repos: Repositories;
  accountId: number | null;
  onAccountChange: (account: StatementAccountChoice | null) => void;
  onImportTransactions: () => void;
  onStoreOnly: (account: StatementAccountChoice) => void;
  /** Disables the actions while another import runs or a file is being read. */
  disabledReason: string | null;
}

export function StatementEntryCard({
  repos,
  accountId,
  onAccountChange,
  onImportTransactions,
  onStoreOnly,
  disabledReason,
}: StatementEntryCardProps) {
  const [accounts, setAccounts] = useState<StatementAccountChoice[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const reasonId = useId();

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const all = await repos.ledger.listAccounts();
        if (cancelled) return;
        setAccounts(
          all
            .filter(isStatementAccount)
            .map((a) => ({ id: a.id, name: a.name }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        );
        setLoadError(null);
      } catch {
        if (!cancelled) setLoadError("The accounts could not be loaded.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos]);

  const selected = accounts.find((a) => a.id === accountId) ?? null;
  const noAccount = selected === null;
  const reason =
    disabledReason ?? (noAccount ? "Pick the account the statement belongs to first." : null);

  return (
    <Card className="import-hub__statement" aria-label="Bank or card statement">
      <h2 className="import-hub__card-title">Bank or card statement</h2>
      <p className="muted">
        Import transactions reads PDF, OFX, QFX or CSV. Store statement only keeps PDF, OFX, QFX,
        CSV or TXT. Files are read on this computer.
      </p>
      <Field label="Account" error={loadError}>
        {(props) => (
          <Select
            {...props}
            value={selected === null ? "" : String(selected.id)}
            onChange={(e) => {
              const next = accounts.find((a) => String(a.id) === e.target.value) ?? null;
              onAccountChange(next);
            }}
          >
            <option value="">Choose an account</option>
            {accounts.map((a) => (
              <option key={a.id} value={String(a.id)}>
                {a.name}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <div className="import-hub__actions">
        <Button
          variant="primary"
          disabled={reason !== null}
          aria-describedby={reason !== null ? reasonId : undefined}
          onClick={onImportTransactions}
        >
          Import transactions
        </Button>
        <Button
          variant="secondary"
          disabled={reason !== null}
          aria-describedby={reason !== null ? reasonId : undefined}
          onClick={() => {
            if (selected !== null) onStoreOnly(selected);
          }}
        >
          Store statement only
        </Button>
      </div>
      {reason !== null && (
        <ActionReason id={reasonId} className="import-hub__reason">
          {reason}
        </ActionReason>
      )}
    </Card>
  );
}
