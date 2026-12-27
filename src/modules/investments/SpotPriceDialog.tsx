/** Dialog: save a manual spot price (per troy ounce) for a metal and date. */
import { useState } from "react";
import { Button, DateInput, Dialog, Field, Select, TextInput } from "../../components";
import { METALS, localToday, setSpotPrice, type Metal, type Repositories } from "../../core";
import { errorText } from "./data";
import { parseScaled } from "./decimal";
import { DEFAULT_SPOT_SCALE, METAL_LABELS } from "./metal-labels";

export interface SpotPriceDialogProps {
  repos: Repositories;
  metal: Metal;
  /** Price scale of each metal's spot commodity; a metal without one uses the core default. */
  scales: Readonly<Partial<Record<Metal, number>>>;
  onClose: () => void;
  onSaved: (message: string) => void;
}

export function SpotPriceDialog({
  repos,
  metal: initial,
  scales,
  onClose,
  onSaved,
}: SpotPriceDialogProps) {
  const [metal, setMetal] = useState<Metal>(initial);
  const [date, setDate] = useState(localToday());
  const [price, setPrice] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save() {
    setError(null);
    setBusy(true);
    try {
      const scale = scales[metal] ?? DEFAULT_SPOT_SCALE;
      const value = parseScaled(price, scale);
      await setSpotPrice(repos, metal, { date, price: value });
      onSaved(`${METAL_LABELS[metal]} spot price saved for ${date}.`);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title="Set spot price"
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
        <Field label="Metal">
          <Select value={metal} onChange={(e) => setMetal(e.target.value as Metal)}>
            {METALS.map((m) => (
              <option key={m} value={m}>
                {METAL_LABELS[m]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Date" required>
          <DateInput value={date} onChange={setDate} />
        </Field>
        <Field label="Price per troy oz" required>
          <TextInput
            autoComplete="off"
            inputMode="decimal"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
          />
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
