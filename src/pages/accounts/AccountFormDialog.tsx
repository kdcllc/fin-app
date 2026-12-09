import type { FormEvent } from "react";
import { Button, Dialog, Field, InlineAlert, Select, TextInput } from "../../components";
import type { AccountSubtype, AccountType, LedgerAccount, TaxLine } from "../../core";
import {
  accountPath,
  describeSubtype,
  taxLineOptionText,
  type AccountFormState,
} from "./account-utils";

export interface AccountFormDialogProps {
  mode: "add" | "edit";
  form: AccountFormState;
  onChange: (next: AccountFormState) => void;
  accountsById: Map<number, LedgerAccount>;
  parentOptions: LedgerAccount[];
  editingAccount: LedgerAccount | null;
  formType: AccountType | null;
  subtypeChoices: readonly AccountSubtype[] | undefined;
  taxLineGroups: Array<{ form: string; lines: TaxLine[] }>;
  taxLoaded: boolean;
  error: string | null;
  busy: boolean;
  onSubmit: (event: FormEvent) => void;
  onCancel: () => void;
}

export function AccountFormDialog(props: AccountFormDialogProps) {
  const { form, onChange, editingAccount, mode } = props;
  return (
    <Dialog open title={mode === "add" ? "Add account" : "Edit account"} onClose={props.onCancel}>
      <form onSubmit={props.onSubmit} aria-label="Account form" className="accounts-dialog-form">
        {props.error !== null ? <InlineAlert tone="error">{props.error}</InlineAlert> : null}
        <Field label="Name">
          <TextInput
            value={form.name}
            onChange={(e) => onChange({ ...form, name: e.target.value })}
          />
        </Field>
        <Field label="Parent">
          <Select
            value={form.parentId}
            onChange={(e) =>
              onChange({
                ...form,
                parentId: e.target.value,
                // Edit mode keeps the type (and so the subtype); add mode may change type.
                subtype: editingAccount !== null ? form.subtype : "",
              })
            }
          >
            <option value="">Select a parent…</option>
            {props.parentOptions.map((account) => (
              <option key={account.id} value={account.id}>
                {accountPath(account, props.accountsById)}
                {account.id === editingAccount?.parent_id ? " (current)" : ""}
              </option>
            ))}
          </Select>
        </Field>
        <p className="accounts-dialog-type">Type: {props.formType ?? "—"}</p>
        {props.subtypeChoices !== undefined ? (
          <Field label="Subtype">
            <Select
              value={form.subtype}
              onChange={(e) => onChange({ ...form, subtype: e.target.value })}
            >
              <option value="">None</option>
              {props.subtypeChoices.map((subtype) => (
                <option key={subtype} value={subtype}>
                  {describeSubtype(subtype)}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        <Field label="Last 4 digits">
          <TextInput
            inputMode="numeric"
            value={form.last4}
            onChange={(e) => onChange({ ...form, last4: e.target.value })}
          />
        </Field>
        <Field label="Tax line">
          <Select
            value={form.taxLineId}
            disabled={!props.taxLoaded}
            onChange={(e) => onChange({ ...form, taxLineId: e.target.value })}
          >
            <option value="">None</option>
            {props.taxLineGroups.map((group) => (
              <optgroup key={group.form} label={group.form}>
                {group.lines.map((line) => (
                  <option key={line.id} value={line.id}>
                    {taxLineOptionText(line)}
                  </option>
                ))}
              </optgroup>
            ))}
          </Select>
        </Field>
        <div className="accounts-dialog-actions">
          <Button onClick={props.onCancel}>Cancel</Button>
          <Button type="submit" variant="primary" loading={props.busy}>
            {mode === "add" ? "Create account" : "Save changes"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
