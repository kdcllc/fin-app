/** Dialog: create a brokerage (or retirement, vault, HSA) account. */
import { useState } from "react";
import { Button, Dialog, Field, Select, TextInput } from "../../components";
import {
  INVESTMENT_ACCOUNT_KINDS,
  RETIREMENT_TYPES,
  createBrokerageAccount,
  type InvestmentAccountKind,
  type Repositories,
  type RetirementType,
} from "../../core";
import { KIND_LABELS, errorText } from "./data";
import { PLAN_TYPE_LABELS, TREATMENT_LABELS, defaultTreatment } from "./retirement-labels";

export interface AddBrokerageDialogProps {
  repos: Repositories;
  onClose: () => void;
  onSaved: (accountId: number) => void;
  /** Preselects the account kind (the Retirement page opens it with "retirement"). */
  initialKind?: InvestmentAccountKind;
}

export function AddBrokerageDialog({
  repos,
  onClose,
  onSaved,
  initialKind,
}: AddBrokerageDialogProps) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<InvestmentAccountKind>(initialKind ?? "brokerage");
  const [retirementType, setRetirementType] = useState<RetirementType>("traditional_ira");
  const [institution, setInstitution] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const created = await createBrokerageAccount(repos, {
        name,
        kind,
        retirementType: kind === "retirement" ? retirementType : null,
        institution: institution.trim() === "" ? null : institution.trim(),
      });
      onSaved(created.account.id);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title="Add brokerage account"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="investments-form">
        <Field label="Account name" required>
          <TextInput autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Kind">
          <Select value={kind} onChange={(e) => setKind(e.target.value as InvestmentAccountKind)}>
            {INVESTMENT_ACCOUNT_KINDS.map((k) => (
              <option key={k} value={k}>
                {KIND_LABELS[k] ?? k}
              </option>
            ))}
          </Select>
        </Field>
        {kind === "retirement" && (
          <Field label="Retirement type">
            <Select
              value={retirementType}
              onChange={(e) => setRetirementType(e.target.value as RetirementType)}
            >
              {RETIREMENT_TYPES.filter((r) => r !== "hsa").map((r) => (
                <option key={r} value={r}>
                  {PLAN_TYPE_LABELS[r]}
                </option>
              ))}
            </Select>
          </Field>
        )}
        <p className="investments-note">
          Tax treatment:{" "}
          {TREATMENT_LABELS[defaultTreatment(kind, kind === "retirement" ? retirementType : null)]}.
          {kind === "hsa" ? " An HSA is tracked here with its own contribution limits." : ""}
        </p>
        <Field label="Institution">
          <TextInput
            autoComplete="off"
            value={institution}
            onChange={(e) => setInstitution(e.target.value)}
          />
        </Field>
        {error !== null && (
          <p className="investments-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
