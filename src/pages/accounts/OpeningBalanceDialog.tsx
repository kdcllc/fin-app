import type { FormEvent } from "react";
import { Button, Dialog, Field, InlineAlert, Select, TextInput } from "../../components";
import type { LedgerAccount } from "../../core";
import { accountPath } from "./account-utils";

export interface OpeningBalanceDialogProps {
  choices: LedgerAccount[];
  accountsById: Map<number, LedgerAccount>;
  accountId: string;
  date: string;
  amount: string;
  error: string | null;
  busy: boolean;
  onAccountId: (value: string) => void;
  onDate: (value: string) => void;
  onAmount: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
  onCancel: () => void;
}

export function OpeningBalanceDialog(props: OpeningBalanceDialogProps) {
  return (
    <Dialog open title="Set opening balance" onClose={props.onCancel}>
      <form
        onSubmit={props.onSubmit}
        aria-label="Opening balance form"
        className="accounts-dialog-form"
      >
        {props.error !== null ? <InlineAlert tone="error">{props.error}</InlineAlert> : null}
        <Field label="Opening balance account">
          <Select value={props.accountId} onChange={(e) => props.onAccountId(e.target.value)}>
            <option value="">Select an account…</option>
            {props.choices.map((account) => (
              <option key={account.id} value={account.id}>
                {accountPath(account, props.accountsById)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Opening balance date">
          <TextInput
            type="date"
            value={props.date}
            onChange={(e) => props.onDate(e.target.value)}
          />
        </Field>
        <Field label="Opening balance amount">
          <TextInput
            inputMode="decimal"
            value={props.amount}
            onChange={(e) => props.onAmount(e.target.value)}
          />
        </Field>
        <div className="accounts-dialog-actions">
          <Button onClick={props.onCancel}>Cancel</Button>
          <Button type="submit" variant="primary" loading={props.busy}>
            Set opening balance
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
