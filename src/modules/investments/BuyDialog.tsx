/** Dialog: record a Buy, or edit an existing Buy (shares, total cost, date, memo). */
import { useEffect, useMemo, useState } from "react";
import { Button, DateInput, Dialog, Field, Money, Select, TextInput } from "../../components";
import {
  addHolding,
  localToday,
  recordBuy,
  replaceInvestmentTransaction,
  valueCents,
  type Commodity,
  type LedgerAccount,
  type Repositories,
  type Transaction,
} from "../../core";
import { buyParts, errorText, listBrokerages, type Brokerage } from "./data";
import { formatScaled, parseScaled } from "./decimal";

export interface BuyDialogProps {
  repos: Repositories;
  /** Edit this Buy instead of recording a new one. */
  editing?: Transaction;
  /** Preselects the brokerage and security of a holding account (new Buy only). */
  holdingAccountId?: number | null;
  onClose: () => void;
  onSaved: (message: string) => void;
}

interface Loaded {
  brokerages: Brokerage[];
  commodities: Commodity[];
  accounts: LedgerAccount[];
}

export function BuyDialog({ repos, editing, holdingAccountId, onClose, onSaved }: BuyDialogProps) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [brokerageId, setBrokerageId] = useState("");
  const [commodityId, setCommodityId] = useState("");
  const [date, setDate] = useState(editing?.date ?? localToday());
  const [shares, setShares] = useState("");
  const [price, setPrice] = useState("");
  const [fee, setFee] = useState("");
  const [total, setTotal] = useState("");
  const [memo, setMemo] = useState(editing?.memo ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [brokerages, commodities, accounts] = await Promise.all([
          listBrokerages(repos),
          repos.commodities.list({ includeArchived: true }),
          repos.ledger.listAccounts(),
        ]);
        if (cancelled) return;
        setLoaded({ brokerages, commodities, accounts });
        const holdingId =
          editing !== undefined
            ? buyParts(editing, accounts)?.holdingAccountId
            : (holdingAccountId ?? undefined);
        const holding = accounts.find((a) => a.id === holdingId);
        if (holding !== undefined) {
          setBrokerageId(String(holding.parent_id ?? ""));
          setCommodityId(String(holding.commodity_id ?? ""));
        } else {
          setBrokerageId(brokerages.length > 0 ? String(brokerages[0].account.id) : "");
          const active = commodities.filter((c) => !c.archived);
          setCommodityId(active.length > 0 ? String(active[0].id) : "");
        }
        if (editing !== undefined) {
          const parts = buyParts(editing, accounts);
          const commodity = commodities.find((c) => c.id === holding?.commodity_id);
          if (parts !== null && commodity !== undefined) {
            setShares(formatScaled(parts.quantity, commodity.quantity_scale).replace(/,/g, ""));
            setTotal(formatScaled(parts.totalCents, 100, 2).replace(/,/g, ""));
          }
        }
      } catch (e) {
        if (!cancelled) setError(errorText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, editing, holdingAccountId]);

  const commodity = loaded?.commodities.find((c) => String(c.id) === commodityId);

  // The cost the new Buy would post, or null while the inputs are incomplete.
  const preview = useMemo(() => {
    if (editing !== undefined || commodity === undefined) return null;
    try {
      const q = parseScaled(shares, commodity.quantity_scale);
      const p = parseScaled(price, commodity.price_scale);
      const f = fee.trim() === "" ? 0 : parseScaled(fee, 100);
      return valueCents(q, commodity.quantity_scale, p, commodity.price_scale) + f;
    } catch {
      return null;
    }
  }, [editing, commodity, shares, price, fee]);

  async function save() {
    if (loaded === null) return;
    setError(null);
    setBusy(true);
    try {
      if (commodity === undefined) throw new Error("Choose a security.");
      const quantity = parseScaled(shares, commodity.quantity_scale);
      if (editing !== undefined) {
        const parts = buyParts(editing, loaded.accounts);
        if (parts === null) throw new Error("This transaction is not a Buy.");
        const totalCents = parseScaled(total, 100);
        await replaceInvestmentTransaction(
          repos,
          editing.id,
          "buy",
          {
            date,
            memo: memo.trim() === "" ? null : memo.trim(),
            payeeId: editing.payee_id,
            holdingAccountId: parts.holdingAccountId,
            quantity,
            costCents: totalCents,
            feeCents: 0,
          },
          { expected: editing },
        );
        onSaved("Buy updated.");
        return;
      }
      const brokerage = Number(brokerageId);
      if (!Number.isSafeInteger(brokerage) || brokerage <= 0) {
        throw new Error("Choose a brokerage account.");
      }
      const unitPrice = parseScaled(price, commodity.price_scale);
      const feeCents = fee.trim() === "" ? 0 : parseScaled(fee, 100);
      const costCents = valueCents(
        quantity,
        commodity.quantity_scale,
        unitPrice,
        commodity.price_scale,
      );
      await repos.withTransaction(async (tx) => {
        const holding = await addHolding(tx, brokerage, commodity.id);
        await recordBuy(tx, {
          holdingAccountId: holding.id,
          date,
          quantity,
          costCents,
          feeCents,
          memo: memo.trim() === "" ? null : memo.trim(),
        });
      });
      onSaved(`Bought ${shares.trim()} ${commodity.symbol ?? commodity.name}.`);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  const title = editing !== undefined ? "Edit Buy" : "Buy";
  return (
    <Dialog
      open
      title={title}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy || loaded === null} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="investments-form">
        <Field label="Brokerage account">
          <Select
            value={brokerageId}
            disabled={editing !== undefined}
            onChange={(e) => setBrokerageId(e.target.value)}
          >
            {loaded?.brokerages.map((b) => (
              <option key={b.account.id} value={b.account.id}>
                {b.account.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Security">
          <Select
            value={commodityId}
            disabled={editing !== undefined}
            onChange={(e) => setCommodityId(e.target.value)}
          >
            {loaded?.commodities
              .filter((c) => !c.archived || String(c.id) === commodityId)
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {c.symbol === null ? c.name : `${c.symbol} — ${c.name}`}
                </option>
              ))}
          </Select>
        </Field>
        <Field label="Date" required>
          <DateInput value={date} onChange={setDate} />
        </Field>
        <Field label="Shares" required>
          <TextInput
            autoComplete="off"
            inputMode="decimal"
            value={shares}
            onChange={(e) => setShares(e.target.value)}
          />
        </Field>
        {editing === undefined ? (
          <>
            <Field label="Price per share" required>
              <TextInput
                autoComplete="off"
                inputMode="decimal"
                value={price}
                onChange={(e) => setPrice(e.target.value)}
              />
            </Field>
            <Field label="Fee">
              <TextInput
                autoComplete="off"
                inputMode="decimal"
                value={fee}
                onChange={(e) => setFee(e.target.value)}
              />
            </Field>
            <p className="investments-total">
              Total cost: {preview === null ? "—" : <Money cents={preview} tone="none" />}
            </p>
          </>
        ) : (
          <Field label="Total cost (fee included)" required>
            <TextInput
              autoComplete="off"
              inputMode="decimal"
              value={total}
              onChange={(e) => setTotal(e.target.value)}
            />
          </Field>
        )}
        <Field label="Memo">
          <TextInput autoComplete="off" value={memo} onChange={(e) => setMemo(e.target.value)} />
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
