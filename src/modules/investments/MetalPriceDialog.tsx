/**
 * Dialog "Check price": open a dealer's page for a metal product in the user's own browser, then
 * save the price per piece they see there as "Your price" with the dealer's name and date.
 * fin-app never reads a dealer's site itself.
 */
import { useEffect, useId, useState } from "react";
import { ExternalLink } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Button, DateInput, Dialog, Field, TextInput } from "../../components";
import {
  METAL_DEALERS,
  dealerSearchQuery,
  localToday,
  type Commodity,
  type MetalProduct,
  type Repositories,
} from "../../core";
import { errorText } from "./data";
import { parseScaled } from "./decimal";

export interface MetalPriceDialogProps {
  repos: Repositories;
  /** The product's commodity (its own price scale). */
  commodity: Commodity;
  /** The product's details, for its saved dealer link; null or absent when unknown. */
  product?: MetalProduct | null;
  onClose: () => void;
  onSaved: (message: string) => void;
}

export function MetalPriceDialog({
  repos,
  commodity,
  product = null,
  onClose,
  onSaved,
}: MetalPriceDialogProps) {
  const listId = useId();
  const [date, setDate] = useState(localToday());
  const [price, setPrice] = useState("");
  const [dealer, setDealer] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Start from the dealer of the last price typed for this product.
  useEffect(() => {
    let cancelled = false;
    void repos.prices
      .listByCommodity(commodity.id)
      .then((prices) => {
        const last = [...prices].reverse().find((p) => p.dealer !== null && p.dealer !== undefined);
        if (!cancelled && last?.dealer) setDealer((d) => (d === "" ? (last.dealer ?? "") : d));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [repos, commodity.id]);

  async function open(url: string, dealerName: string | null) {
    setError(null);
    if (dealerName !== null && dealer.trim() === "") setDealer(dealerName);
    try {
      await openUrl(url);
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function save() {
    setError(null);
    setBusy(true);
    try {
      const value = parseScaled(price, commodity.price_scale);
      if (value <= 0) throw new Error("A price must be above zero.");
      const from = dealer.trim();
      await repos.prices.upsert({
        commodity_id: commodity.id,
        date,
        price: value,
        source: "manual",
        dealer: from === "" ? null : from,
      });
      onSaved(
        `Your price for ${commodity.name} saved for ${date}${from === "" ? "" : ` (${from})`}.`,
      );
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  const query = dealerSearchQuery(commodity.name);
  return (
    <Dialog
      open
      title="Check price"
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
        <p className="investments-note">
          Open a dealer&rsquo;s page in your browser, then type the price per piece you see.
        </p>
        <div className="investments-buttons" role="group" aria-label="Dealer pages">
          {product?.price_url ? (
            <Button
              size="sm"
              icon={<ExternalLink size={14} />}
              aria-label={`Open your dealer link for ${commodity.name}`}
              onClick={() => void open(product.price_url ?? "", null)}
            >
              Your dealer link
            </Button>
          ) : null}
          {METAL_DEALERS.map((d) => (
            <Button
              key={d.id}
              size="sm"
              icon={<ExternalLink size={14} />}
              aria-label={`Search ${d.name} for ${commodity.name}`}
              onClick={() => void open(d.searchUrl(query), d.name)}
            >
              {d.name}
            </Button>
          ))}
        </div>
        <Field label="Dealer" hint="Where you read the price; saved with it.">
          <TextInput
            list={listId}
            autoComplete="off"
            maxLength={60}
            value={dealer}
            onChange={(e) => setDealer(e.target.value)}
          />
        </Field>
        <datalist id={listId}>
          {METAL_DEALERS.map((d) => (
            <option key={d.id} value={d.name} />
          ))}
        </datalist>
        <Field label="Date" required>
          <DateInput value={date} onChange={setDate} />
        </Field>
        <Field label="Price per piece (dollars)" required>
          <TextInput
            inputMode="decimal"
            autoComplete="off"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
          />
        </Field>
        <p className="investments-note">
          Your prices win over live prices for the same date. A product valued by My prices uses the
          newest one.
        </p>
        {error !== null && (
          <p className="investments-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
