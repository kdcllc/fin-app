/** Dialog: move pieces of a metal holding to another place (not a sale; lots keep date and cost). */
import { useEffect, useState } from "react";
import { Button, DateInput, Dialog, Field, Select, TextInput } from "../../components";
import {
  localToday,
  metalLots,
  moveMetal,
  type Commodity,
  type MetalLotRow,
  type Repositories,
  type SellLotChoice,
} from "../../core";
import { errorText, listBrokerages, type Brokerage } from "./data";
import { formatScaled, parseScaled } from "./decimal";

export interface MoveMetalDialogProps {
  repos: Repositories;
  /** The holding account the pieces leave. */
  holdingAccountId: number;
  onClose: () => void;
  onSaved: (message: string) => void;
}

interface Loaded {
  commodity: Commodity;
  fromName: string;
  targets: Brokerage[];
  lots: MetalLotRow[];
}

export function MoveMetalDialog({
  repos,
  holdingAccountId,
  onClose,
  onSaved,
}: MoveMetalDialogProps) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [toId, setToId] = useState("");
  const [pieces, setPieces] = useState("");
  const [date, setDate] = useState(localToday());
  const [mode, setMode] = useState<"oldest" | "choose">("oldest");
  const [picks, setPicks] = useState<Record<number, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const holding = await repos.ledger.getAccount(holdingAccountId);
        if (holding === null || holding.commodity_id == null || holding.parent_id === null) {
          throw new Error("Choose a holding to move.");
        }
        const commodity = await repos.commodities.get(holding.commodity_id);
        if (commodity === null) throw new Error("This commodity no longer exists.");
        const from = await repos.investmentAccounts.get(holding.parent_id);
        const brokerages = await listBrokerages(repos);
        const fromName = brokerages.find((b) => b.account.id === holding.parent_id)?.account.name;
        const targets = brokerages.filter(
          (b) =>
            b.account.id !== holding.parent_id &&
            from !== null &&
            b.details.tax_treatment === from.tax_treatment,
        );
        const lots = (await metalLots(repos, holdingAccountId)).filter((l) => l.piecesOpen > 0);
        if (cancelled) return;
        setLoaded({ commodity, fromName: fromName ?? holding.name, targets, lots });
        setToId((cur) =>
          cur !== "" || targets.length === 0 ? cur : String(targets[0].account.id),
        );
      } catch (e) {
        if (!cancelled) setError(errorText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, holdingAccountId]);

  async function save() {
    if (loaded === null) return;
    setError(null);
    setBusy(true);
    try {
      const scale = loaded.commodity.quantity_scale;
      const quantity = parseScaled(pieces, scale);
      let lots: SellLotChoice[] | undefined;
      if (mode === "choose") {
        lots = [];
        let sum = 0;
        for (const lot of loaded.lots) {
          const text = picks[lot.lot.id] ?? "";
          if (text.trim() === "") continue;
          const q = parseScaled(text, scale);
          if (q > 0) {
            lots.push({ lotId: lot.lot.id, quantity: q });
            sum += q;
          }
        }
        if (sum !== quantity) {
          throw new Error("The pieces chosen from the lots must add up to the pieces moved.");
        }
      }
      const target = Number(toId);
      if (!Number.isSafeInteger(target) || target <= 0) throw new Error("Choose where to move to.");
      await moveMetal(repos, {
        date,
        fromHoldingAccountId: holdingAccountId,
        toLocationId: target,
        quantity,
        lots,
      });
      onSaved(`Moved ${pieces.trim()} ${loaded.commodity.name}.`);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      title="Move metal"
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
        <p className="investments-note">
          A move is not a sale: the pieces keep their purchase date and cost.
        </p>
        <Field label="From">
          <TextInput
            autoComplete="off"
            readOnly
            value={loaded === null ? "" : `${loaded.commodity.name} at ${loaded.fromName}`}
          />
        </Field>
        <Field label="To">
          <Select value={toId} onChange={(e) => setToId(e.target.value)}>
            {loaded?.targets.map((b) => (
              <option key={b.account.id} value={b.account.id}>
                {b.account.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Pieces" required>
          <TextInput
            autoComplete="off"
            inputMode="decimal"
            value={pieces}
            onChange={(e) => setPieces(e.target.value)}
          />
        </Field>
        <Field label="Date" required>
          <DateInput value={date} onChange={setDate} />
        </Field>
        <fieldset className="investments-lots">
          <legend>Lots</legend>
          <label>
            <input
              type="radio"
              name="move-lot-mode"
              checked={mode === "oldest"}
              onChange={() => setMode("oldest")}
            />{" "}
            Oldest first
          </label>
          <label>
            <input
              type="radio"
              name="move-lot-mode"
              checked={mode === "choose"}
              onChange={() => setMode("choose")}
            />{" "}
            Choose lots
          </label>
          {mode === "choose" && loaded !== null && (
            <ul className="investments-lot-picks">
              {loaded.lots.map((l) => (
                <li key={l.lot.id}>
                  <Field
                    label={`Lot bought ${l.lot.open_date} (${formatScaled(l.piecesOpen, loaded.commodity.quantity_scale)} held)`}
                  >
                    <TextInput
                      autoComplete="off"
                      inputMode="decimal"
                      value={picks[l.lot.id] ?? ""}
                      onChange={(e) => setPicks((p) => ({ ...p, [l.lot.id]: e.target.value }))}
                    />
                  </Field>
                </li>
              ))}
            </ul>
          )}
        </fieldset>
        {error !== null && (
          <p className="investments-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
