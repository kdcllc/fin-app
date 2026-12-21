/** Dialog: record a Sell, closing lots FIFO (preselected) or by a specific selection. */
import { useEffect, useMemo, useState } from "react";
import { Button, DateInput, Dialog, Field, Money, Select, TextInput } from "../../components";
import {
  localToday,
  recordSell,
  valueCents,
  type Commodity,
  type LedgerAccount,
  type Repositories,
  type SellLotChoice,
} from "../../core";
import { errorText, listBrokerages } from "./data";
import { formatScaled, parseScaled } from "./decimal";

export interface SellDialogProps {
  repos: Repositories;
  holdingAccountId?: number | null;
  onClose: () => void;
  onSaved: (message: string) => void;
}

interface HoldingChoice {
  account: LedgerAccount;
  brokerageName: string;
  commodity: Commodity;
}

interface OpenLot {
  id: number;
  openDate: string;
  /** Scaled units still open. */
  open: number;
}

export function SellDialog({ repos, holdingAccountId, onClose, onSaved }: SellDialogProps) {
  const [choices, setChoices] = useState<HoldingChoice[] | null>(null);
  const [holdingId, setHoldingId] = useState(
    holdingAccountId == null ? "" : String(holdingAccountId),
  );
  const [lots, setLots] = useState<OpenLot[]>([]);
  const [mode, setMode] = useState<"fifo" | "specific">("fifo");
  const [picks, setPicks] = useState<Record<number, string>>({});
  const [date, setDate] = useState(localToday());
  const [shares, setShares] = useState("");
  const [price, setPrice] = useState("");
  const [fee, setFee] = useState("");
  const [memo, setMemo] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const brokerages = await listBrokerages(repos);
        const names = new Map(brokerages.map((b) => [b.account.id, b.account.name]));
        const out: HoldingChoice[] = [];
        for (const account of await repos.ledger.listAccounts()) {
          if (account.commodity_id == null || account.archived) continue;
          if (account.parent_id === null || !names.has(account.parent_id)) continue;
          const commodity = await repos.commodities.get(account.commodity_id);
          if (commodity === null) continue;
          out.push({ account, brokerageName: names.get(account.parent_id) ?? "", commodity });
        }
        if (cancelled) return;
        setChoices(out);
        setHoldingId((current) =>
          current !== "" || out.length === 0 ? current : String(out[0].account.id),
        );
      } catch (e) {
        if (!cancelled) setError(errorText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos]);

  useEffect(() => {
    const id = Number(holdingId);
    if (holdingId === "" || !Number.isSafeInteger(id)) return;
    let cancelled = false;
    void (async () => {
      try {
        const open: OpenLot[] = [];
        for (const lot of await repos.lots.listOpenByAccount(id)) {
          const closed = (await repos.lots.listAssignmentsByLot(lot.id)).reduce(
            (sum, a) => sum + a.quantity,
            0,
          );
          if (lot.quantity - closed > 0) {
            open.push({ id: lot.id, openDate: lot.open_date, open: lot.quantity - closed });
          }
        }
        const details = choices?.find((c) => c.account.id === id)?.account.parent_id ?? null;
        const method =
          details === null
            ? null
            : (await repos.investmentAccounts.get(details))?.cost_basis_method;
        if (cancelled) return;
        setLots(open);
        setPicks({});
        setMode(method === "specific" ? "specific" : "fifo");
      } catch (e) {
        if (!cancelled) setError(errorText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, holdingId, choices]);

  const selected = choices?.find((c) => String(c.account.id) === holdingId);
  const commodity = selected?.commodity;

  const proceeds = useMemo(() => {
    if (commodity === undefined) return null;
    try {
      const q = parseScaled(shares, commodity.quantity_scale);
      const p = parseScaled(price, commodity.price_scale);
      return valueCents(q, commodity.quantity_scale, p, commodity.price_scale);
    } catch {
      return null;
    }
  }, [commodity, shares, price]);

  async function save() {
    setError(null);
    setBusy(true);
    try {
      if (selected === undefined || commodity === undefined) throw new Error("Choose a holding.");
      const quantity = parseScaled(shares, commodity.quantity_scale);
      const unitPrice = parseScaled(price, commodity.price_scale);
      const feeCents = fee.trim() === "" ? 0 : parseScaled(fee, 100);
      let chosen: SellLotChoice[] | undefined;
      if (mode === "specific") {
        chosen = [];
        for (const lot of lots) {
          const text = picks[lot.id] ?? "";
          if (text.trim() === "") continue;
          const q = parseScaled(text, commodity.quantity_scale);
          if (q > 0) chosen.push({ lotId: lot.id, quantity: q });
        }
        if (chosen.length === 0) throw new Error("Enter the shares to sell from at least one lot.");
      }
      await recordSell(repos, {
        holdingAccountId: selected.account.id,
        date,
        quantity,
        proceedsCents: valueCents(
          quantity,
          commodity.quantity_scale,
          unitPrice,
          commodity.price_scale,
        ),
        feeCents,
        memo: memo.trim() === "" ? null : memo.trim(),
        ...(chosen === undefined ? {} : { lots: chosen }),
      });
      onSaved(`Sold ${shares.trim()} ${commodity.symbol ?? commodity.name}.`);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title="Sell"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy || choices === null} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="investments-form">
        <Field label="Holding">
          <Select value={holdingId} onChange={(e) => setHoldingId(e.target.value)}>
            {choices?.map((c) => (
              <option key={c.account.id} value={c.account.id}>
                {`${c.brokerageName}: ${c.commodity.symbol ?? c.commodity.name}`}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Date" required>
          <DateInput value={date} onChange={setDate} />
        </Field>
        <Field label="Shares" required>
          <TextInput
            inputMode="decimal"
            value={shares}
            onChange={(e) => setShares(e.target.value)}
          />
        </Field>
        <Field label="Price per share" required>
          <TextInput inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
        </Field>
        <Field label="Fee">
          <TextInput inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} />
        </Field>
        <p className="investments-total">
          Proceeds: {proceeds === null ? "—" : <Money cents={proceeds} tone="none" />}
        </p>
        <fieldset className="investments-lots">
          <legend>Lots</legend>
          <label>
            <input
              type="radio"
              name="lot-mode"
              checked={mode === "fifo"}
              onChange={() => setMode("fifo")}
            />{" "}
            Oldest first (FIFO)
          </label>
          <label>
            <input
              type="radio"
              name="lot-mode"
              checked={mode === "specific"}
              onChange={() => setMode("specific")}
            />{" "}
            Choose lots
          </label>
          {mode === "specific" && commodity !== undefined && (
            <ul className="investments-lot-picks">
              {lots.map((lot) => (
                <li key={lot.id}>
                  <Field
                    label={`Lot opened ${lot.openDate} (${formatScaled(lot.open, commodity.quantity_scale)} open)`}
                  >
                    <TextInput
                      inputMode="decimal"
                      value={picks[lot.id] ?? ""}
                      onChange={(e) => setPicks((p) => ({ ...p, [lot.id]: e.target.value }))}
                    />
                  </Field>
                </li>
              ))}
            </ul>
          )}
        </fieldset>
        <Field label="Memo">
          <TextInput value={memo} onChange={(e) => setMemo(e.target.value)} />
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
