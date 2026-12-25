/**
 * "Donate" dialog for an issued invoice: records all or part of the balance as donated services
 * (a credit note labelled "donation"), given personally or by one of the user's businesses.
 * Nothing posts to the ledger. All data goes through `src/core`; money is integer cents.
 */
import { useEffect, useState } from "react";
import {
  Button,
  DateInput,
  Dialog,
  Field,
  InlineAlert,
  Select,
  TextInput,
} from "../../../components";
import {
  donateInvoice,
  formatLocalIsoDate,
  listBusinesses,
  parseMoneyToCents,
  type Business,
  type DonationGiver,
  type InvoiceWithBalance,
  type Repositories,
} from "../../../core";
import { centsToDollarText } from "./invoice-format";

export interface DonateInvoiceDialogProps {
  repos: Repositories;
  invoice: Pick<InvoiceWithBalance, "id" | "business_id" | "balance_cents">;
  onClose: () => void;
  /** Called after the donation was saved, with a success message naming the credit note. */
  onDonated: (message: string) => void;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function DonateInvoiceDialog({
  repos,
  invoice,
  onClose,
  onDonated,
}: DonateInvoiceDialogProps) {
  const balance = Math.max(invoice.balance_cents, 0);
  const [amount, setAmount] = useState(() => centsToDollarText(balance));
  const [giver, setGiver] = useState<DonationGiver>("personal");
  const [giverBusinessId, setGiverBusinessId] = useState(String(invoice.business_id));
  const [businesses, setBusinesses] = useState<Business[]>([]);
  const [note, setNote] = useState("Donated services");
  const [date, setDate] = useState(() => formatLocalIsoDate(new Date()));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void listBusinesses(repos)
      .then((list) => {
        if (!cancelled) setBusinesses(list);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos]);

  async function save() {
    const cents = parseMoneyToCents(amount);
    if (cents === null || cents <= 0) {
      setError("Enter a donation amount such as 50.00.");
      return;
    }
    if (cents > balance) {
      setError("The donation cannot exceed the invoice balance.");
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      setError("Enter the donation date.");
      return;
    }
    setError(null);
    setSaving(true);
    try {
      const credit = await donateInvoice(repos, invoice.id, {
        amount_cents: cents,
        giver,
        giver_business_id: giver === "business" ? Number(giverBusinessId) : null,
        description: note.trim() === "" ? undefined : note.trim(),
        issue_date: date,
      });
      onDonated(`Donation recorded with credit note ${credit.number}.`);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      title="Donate invoice"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={saving} onClick={() => void save()}>
            Donate
          </Button>
        </>
      }
    >
      <div className="settings-stack">
        <p>
          Record this work as donated to the customer. The amount comes off the balance like a
          credit note. Nothing is added to your accounts.
        </p>
        <Field
          label="Donation amount ($)"
          hint={`Up to the balance of ${centsToDollarText(balance)}.`}
        >
          <TextInput
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </Field>
        <Field label="Given by">
          <Select value={giver} onChange={(e) => setGiver(e.target.value as DonationGiver)}>
            <option value="personal">Me personally</option>
            <option value="business">A business</option>
          </Select>
        </Field>
        {giver === "business" && (
          <Field label="Giving business">
            <Select value={giverBusinessId} onChange={(e) => setGiverBusinessId(e.target.value)}>
              {businesses.length === 0 && (
                <option value={String(invoice.business_id)}>This invoice's business</option>
              )}
              {businesses.map((b) => (
                <option key={b.id} value={String(b.id)}>
                  {b.name}
                </option>
              ))}
            </Select>
          </Field>
        )}
        <Field label="Note">
          <TextInput value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <Field label="Date">
          {(props) => (
            <DateInput id={props.id} aria-label="Donation date" value={date} onChange={setDate} />
          )}
        </Field>
        <InlineAlert tone="info">
          The value of donated time isn&apos;t a tax deduction (IRS Publication 526). Out-of-pocket
          costs for this work can be linked to the donation after you save it.
        </InlineAlert>
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      </div>
    </Dialog>
  );
}
