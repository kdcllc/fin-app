/** Create or edit one insurance policy. */
import { useState, type FormEvent } from "react";
import { Button, DateInput, Field, InlineAlert, Select, TextInput } from "../../components";
import { rewriteIndexes } from "../../bill-library";
import type { InsurancePolicy, Payee, PolicyOwner, Repositories } from "../../core";

export interface PolicyFormProps {
  repos: Repositories;
  /** Null while creating. */
  policy: InsurancePolicy | null;
  payees: Payee[];
  onSaved: (policy: InsurancePolicy) => void;
  onCancel: () => void;
}

export function PolicyForm({ repos, policy, payees, onSaved, onCancel }: PolicyFormProps) {
  const [owner, setOwner] = useState<PolicyOwner>(policy?.owner ?? "personal");
  const [insurer, setInsurer] = useState(policy?.insurer ?? "");
  const [label, setLabel] = useState(policy?.label ?? "");
  const [number, setNumber] = useState(policy?.policy_number ?? "");
  const [start, setStart] = useState(policy?.term_start ?? "");
  const [end, setEnd] = useState(policy?.term_end ?? "");
  const [payeeId, setPayeeId] = useState(
    policy?.payee_id === null || !policy ? "" : String(policy.payee_id),
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const fields = {
        insurer,
        label,
        policy_number: number.trim() === "" ? null : number.trim(),
        term_start: start === "" ? null : start,
        term_end: end === "" ? null : end,
        payee_id: payeeId === "" ? null : Number(payeeId),
        owner,
      };
      const saved =
        policy === null
          ? await repos.insurance.createPolicy(fields)
          : await repos.insurance.updatePolicy(policy.id, fields);
      if (saved === null) throw new Error("That policy no longer exists.");
      try {
        await rewriteIndexes(repos);
      } catch (e) {
        console.warn("Index files could not be updated", e);
      }
      onSaved(saved);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The policy could not be saved.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="insurance-form" onSubmit={(e) => void submit(e)} aria-label="Policy">
      <Field
        label="Covers"
        hint="Personal: home, auto, life, health. Business: a business you own."
      >
        <Select value={owner} onChange={(e) => setOwner(e.target.value as PolicyOwner)}>
          <option value="personal">Personal</option>
          <option value="business">Business</option>
        </Select>
      </Field>
      <Field label="Insurer" required>
        <TextInput value={insurer} onChange={(e) => setInsurer(e.target.value)} />
      </Field>
      <Field label="Policy label" required>
        <TextInput value={label} onChange={(e) => setLabel(e.target.value)} />
      </Field>
      <Field label="Policy number">
        <TextInput value={number} onChange={(e) => setNumber(e.target.value)} />
      </Field>
      <Field label="Term start">
        {(p) => <DateInput {...p} value={start} onChange={setStart} />}
      </Field>
      <Field label="Term end">{(p) => <DateInput {...p} value={end} onChange={setEnd} />}</Field>
      <Field label="Payee (optional)">
        <Select value={payeeId} onChange={(e) => setPayeeId(e.target.value)}>
          <option value="">None</option>
          {payees.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
      </Field>
      {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
      <div className="insurance-form__actions">
        <Button type="submit" variant="primary" disabled={saving}>
          {policy === null ? "Create policy" : "Save policy"}
        </Button>
        <Button type="button" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
