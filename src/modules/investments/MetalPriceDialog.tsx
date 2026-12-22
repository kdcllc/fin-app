/** Dialog: save a manual "Your price" (per piece) for a metal product on a date. */
import { useState } from "react";
import { Button, DateInput, Dialog, Field, TextInput } from "../../components";
import { localToday, type Commodity, type Repositories } from "../../core";
import { errorText } from "./data";
import { parseScaled } from "./decimal";

export interface MetalPriceDialogProps {
  repos: Repositories;
  /** The product's commodity (its own price scale). */
  commodity: Commodity;
  onClose: () => void;
  onSaved: (message: string) => void;
}

export function MetalPriceDialog({ repos, commodity, onClose, onSaved }: MetalPriceDialogProps) {
  const [date, setDate] = useState(localToday());
  const [price, setPrice] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save() {
    setError(null);
    setBusy(true);
    try {
      const value = parseScaled(price, commodity.price_scale);
      if (value <= 0) throw new Error("A price must be above zero.");
      await repos.prices.upsert({
        commodity_id: commodity.id,
        date,
        price: value,
        source: "manual",
      });
      onSaved(`Your price for ${commodity.name} saved for ${date}.`);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title="Your price"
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
        <p className="investments-note">{commodity.name}</p>
        <Field label="Date" required>
          <DateInput value={date} onChange={setDate} />
        </Field>
        <Field label="Price per piece (dollars)" required>
          <TextInput inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
        </Field>
        <p className="investments-note">Manual prices win over live prices for the same date.</p>
        {error !== null && (
          <p className="investments-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
