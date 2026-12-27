/**
 * Dialog: record or edit the other investment activities — dividend, interest, reinvested
 * dividend, capital gain distribution, return of capital, split, fee and transfer in kind.
 * Amounts and shares are exact decimal text (decimal.ts); edits save through
 * `replaceInvestmentTransaction`.
 */
import { useEffect, useState } from "react";
import { Button, DateInput, Dialog, Field, Select, TextInput } from "../../components";
import {
  getRegister,
  localToday,
  recordCapitalGainDistribution,
  recordDividend,
  recordInterest,
  recordInvestmentFee,
  recordReinvestedDividend,
  recordReturnOfCapital,
  recordStockSplit,
  replaceInvestmentTransaction,
  transferInKind,
  type InvestmentEntry,
  type InvestmentInputs,
  type Repositories,
  type Transaction,
} from "../../core";
import {
  errorText,
  listBrokerages,
  listHoldings,
  splitChange,
  splitRatio,
  type Brokerage,
  type HoldingChoice,
} from "./data";
import { ACTIVITY_TITLES, type ActivityKind } from "./activities";
import { formatScaled, parseScaled } from "./decimal";

export type { ActivityKind } from "./activities";

type ActivityEntry = Extract<InvestmentEntry, { kind: ActivityKind }>;

const CASH_KINDS: readonly ActivityKind[] = [
  "dividend",
  "interest",
  "fee",
  "capital_gain_distribution",
];

export interface ActivityDialogProps {
  repos: Repositories;
  kind: ActivityKind;
  /** Edit this transaction (read with `investmentInputOf`) instead of recording a new one. */
  editing?: { transaction: Transaction; entry: ActivityEntry };
  /** Preselects a holding (and its brokerage) for a new entry. */
  holdingAccountId?: number | null;
  onClose: () => void;
  onSaved: (message: string) => void;
}

interface Loaded {
  brokerages: Brokerage[];
  holdings: HoldingChoice[];
}

/** Scaled units held just before `date` (and before `excludeId` on that date). */
async function heldBefore(
  repos: Repositories,
  holdingId: number,
  date: string,
  excludeId?: number,
): Promise<number> {
  let held = 0;
  for (const row of await getRegister(repos.ledger, holdingId)) {
    if (row.transaction_id === excludeId || row.date > date) continue;
    if (row.date === date && excludeId !== undefined && row.transaction_id > excludeId) continue;
    held += row.quantity ?? 0;
  }
  return held;
}

const money = (cents: number | undefined) =>
  cents === undefined ? "" : formatScaled(cents, 100, 2).replace(/,/g, "");

export function ActivityDialog({
  repos,
  kind,
  editing,
  holdingAccountId,
  onClose,
  onSaved,
}: ActivityDialogProps) {
  const cashKind = CASH_KINDS.includes(kind);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [brokerageId, setBrokerageId] = useState("");
  const [holdingId, setHoldingId] = useState(
    holdingAccountId == null ? "" : String(holdingAccountId),
  );
  const [toBrokerageId, setToBrokerageId] = useState("");
  const [date, setDate] = useState(editing?.entry.input.date ?? localToday());
  const [amount, setAmount] = useState("");
  const [longAmount, setLongAmount] = useState("");
  const [shares, setShares] = useState("");
  const [ratioNew, setRatioNew] = useState("2");
  const [ratioOld, setRatioOld] = useState("1");
  const [memo, setMemo] = useState(editing?.entry.input.memo ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [brokerages, holdings] = await Promise.all([
          listBrokerages(repos),
          listHoldings(repos),
        ]);
        if (cancelled) return;
        setLoaded({ brokerages, holdings });
        const preset = holdings.find((h) => h.account.id === holdingAccountId);
        const firstHolding = preset ?? holdings[0];
        if (editing === undefined) {
          setHoldingId(firstHolding === undefined ? "" : String(firstHolding.account.id));
          setBrokerageId(
            preset !== undefined
              ? String(preset.brokerageId)
              : brokerages.length > 0
                ? String(brokerages[0].account.id)
                : "",
          );
          const other = brokerages.find((b) => b.account.id !== firstHolding?.brokerageId);
          setToBrokerageId(other === undefined ? "" : String(other.account.id));
          return;
        }
        const { entry } = editing;
        const holdingOf = (id: number) => holdings.find((h) => h.account.id === id);
        switch (entry.kind) {
          case "dividend":
          case "interest":
          case "fee":
            setBrokerageId(String(entry.input.accountId));
            setAmount(money(entry.input.amountCents));
            break;
          case "capital_gain_distribution":
            setBrokerageId(String(entry.input.accountId));
            setAmount(money(entry.input.shortTermCents ?? 0));
            setLongAmount(money(entry.input.longTermCents ?? 0));
            break;
          case "reinvested_dividend": {
            const h = holdingOf(entry.input.holdingAccountId);
            setHoldingId(String(entry.input.holdingAccountId));
            setAmount(money(entry.input.amountCents));
            if (h !== undefined) {
              setShares(
                formatScaled(entry.input.quantity, h.commodity.quantity_scale).replace(/,/g, ""),
              );
            }
            break;
          }
          case "return_of_capital":
            setHoldingId(String(entry.input.holdingAccountId));
            setAmount(money(entry.input.amountCents));
            break;
          case "stock_split": {
            setHoldingId(String(entry.input.holdingAccountId));
            const held = await heldBefore(
              repos,
              entry.input.holdingAccountId,
              entry.input.date,
              editing.transaction.id,
            );
            const ratio = splitRatio(held, entry.input.quantityChange);
            if (cancelled) return;
            setRatioNew(String(ratio.newUnits));
            setRatioOld(String(ratio.oldUnits));
            break;
          }
          case "transfer_in_kind": {
            const h = holdingOf(entry.input.fromHoldingAccountId);
            setHoldingId(String(entry.input.fromHoldingAccountId));
            setToBrokerageId(String(entry.input.toBrokerageId));
            if (h !== undefined) {
              setShares(
                formatScaled(entry.input.quantity, h.commodity.quantity_scale).replace(/,/g, ""),
              );
            }
            break;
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

  const holding = loaded?.holdings.find((h) => String(h.account.id) === holdingId);

  async function buildInput(): Promise<InvestmentInputs[ActivityKind]> {
    const base = {
      date,
      memo: memo.trim() === "" ? null : memo.trim(),
      payeeId: editing?.entry.input.payeeId ?? null,
    };
    const cents = (text: string) => (text.trim() === "" ? 0 : parseScaled(text, 100));
    if (cashKind) {
      const accountId = Number(brokerageId);
      if (!Number.isSafeInteger(accountId) || accountId <= 0)
        throw new Error("Choose a brokerage account.");
      if (kind === "capital_gain_distribution") {
        return {
          ...base,
          accountId,
          shortTermCents: cents(amount),
          longTermCents: cents(longAmount),
        };
      }
      return { ...base, accountId, amountCents: parseScaled(amount, 100) };
    }
    if (holding === undefined) throw new Error("Choose a holding.");
    const holdingAccountId = holding.account.id;
    const qs = holding.commodity.quantity_scale;
    switch (kind) {
      case "reinvested_dividend":
        return {
          ...base,
          holdingAccountId,
          amountCents: parseScaled(amount, 100),
          quantity: parseScaled(shares, qs),
        };
      case "return_of_capital":
        return { ...base, holdingAccountId, amountCents: parseScaled(amount, 100) };
      case "stock_split": {
        const n = parseScaled(ratioNew, 1);
        const o = parseScaled(ratioOld, 1);
        const held = await heldBefore(repos, holdingAccountId, date, editing?.transaction.id);
        return {
          ...base,
          holdingAccountId,
          quantityChange: splitChange(held, BigInt(n), BigInt(o)),
        };
      }
      default: {
        const to = Number(toBrokerageId);
        if (!Number.isSafeInteger(to) || to <= 0)
          throw new Error("Choose the account to transfer to.");
        const quantity = parseScaled(shares, qs);
        const prior = editing?.entry.kind === "transfer_in_kind" ? editing.entry.input : undefined;
        const keepLots =
          prior?.lots !== undefined &&
          prior.quantity === quantity &&
          prior.fromHoldingAccountId === holdingAccountId;
        return {
          ...base,
          fromHoldingAccountId: holdingAccountId,
          toBrokerageId: to,
          quantity,
          ...(keepLots ? { lots: prior.lots } : {}),
        };
      }
    }
  }

  async function record(input: InvestmentInputs[ActivityKind]): Promise<void> {
    switch (kind) {
      case "dividend":
        await recordDividend(repos, input as InvestmentInputs["dividend"]);
        return;
      case "interest":
        await recordInterest(repos, input as InvestmentInputs["interest"]);
        return;
      case "fee":
        await recordInvestmentFee(repos, input as InvestmentInputs["fee"]);
        return;
      case "capital_gain_distribution":
        await recordCapitalGainDistribution(
          repos,
          input as InvestmentInputs["capital_gain_distribution"],
        );
        return;
      case "reinvested_dividend":
        await recordReinvestedDividend(repos, input as InvestmentInputs["reinvested_dividend"]);
        return;
      case "return_of_capital":
        await recordReturnOfCapital(repos, input as InvestmentInputs["return_of_capital"]);
        return;
      case "stock_split":
        await recordStockSplit(repos, input as InvestmentInputs["stock_split"]);
        return;
      case "transfer_in_kind":
        await transferInKind(repos, input as InvestmentInputs["transfer_in_kind"]);
        return;
    }
  }

  async function save() {
    setError(null);
    setBusy(true);
    try {
      const input = await buildInput();
      if (editing !== undefined) {
        await replaceInvestmentTransaction(repos, editing.transaction.id, kind, input, {
          expected: editing.transaction,
        });
        onSaved(`${ACTIVITY_TITLES[kind]} updated.`);
        return;
      }
      await record(input);
      onSaved(`${ACTIVITY_TITLES[kind]} recorded.`);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  const title =
    editing === undefined ? ACTIVITY_TITLES[kind] : `Edit ${ACTIVITY_TITLES[kind].toLowerCase()}`;
  const locked = editing !== undefined;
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
        {cashKind ? (
          <Field label="Brokerage account">
            <Select
              value={brokerageId}
              disabled={locked}
              onChange={(e) => setBrokerageId(e.target.value)}
            >
              {loaded?.brokerages.map((b) => (
                <option key={b.account.id} value={b.account.id}>
                  {b.account.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : (
          <Field label={kind === "transfer_in_kind" ? "From holding" : "Holding"}>
            <Select
              value={holdingId}
              disabled={locked}
              onChange={(e) => setHoldingId(e.target.value)}
            >
              {loaded?.holdings.map((h) => (
                <option key={h.account.id} value={h.account.id}>
                  {`${h.brokerageName}: ${h.commodity.symbol ?? h.commodity.name}`}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {kind === "transfer_in_kind" && (
          <Field label="To brokerage account">
            <Select
              value={toBrokerageId}
              disabled={locked}
              onChange={(e) => setToBrokerageId(e.target.value)}
            >
              {loaded?.brokerages
                .filter((b) => b.account.id !== holding?.brokerageId)
                .map((b) => (
                  <option key={b.account.id} value={b.account.id}>
                    {b.account.name}
                  </option>
                ))}
            </Select>
          </Field>
        )}
        <Field label="Date" required>
          <DateInput value={date} onChange={setDate} />
        </Field>
        {kind === "capital_gain_distribution" ? (
          <>
            <Field label="Short-term amount">
              <TextInput
                autoComplete="off"
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </Field>
            <Field label="Long-term amount">
              <TextInput
                autoComplete="off"
                inputMode="decimal"
                value={longAmount}
                onChange={(e) => setLongAmount(e.target.value)}
              />
            </Field>
          </>
        ) : kind === "stock_split" ? (
          <div className="investments-ratio">
            <Field label="New shares" required>
              <TextInput
                autoComplete="off"
                inputMode="numeric"
                value={ratioNew}
                onChange={(e) => setRatioNew(e.target.value)}
              />
            </Field>
            <span className="investments-ratio-for">for</span>
            <Field label="Old shares" required>
              <TextInput
                autoComplete="off"
                inputMode="numeric"
                value={ratioOld}
                onChange={(e) => setRatioOld(e.target.value)}
              />
            </Field>
          </div>
        ) : kind === "transfer_in_kind" ? null : (
          <Field label="Amount" required>
            <TextInput
              autoComplete="off"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </Field>
        )}
        {(kind === "reinvested_dividend" || kind === "transfer_in_kind") && (
          <Field label="Shares" required>
            <TextInput
              autoComplete="off"
              inputMode="decimal"
              value={shares}
              onChange={(e) => setShares(e.target.value)}
            />
          </Field>
        )}
        {kind === "stock_split" && (
          <p className="investments-note">
            2 for 1 doubles the shares held on the date; 1 for 4 is a reverse split. Cost basis is
            unchanged.
          </p>
        )}
        {kind === "transfer_in_kind" && (
          <p className="investments-note">
            Shares move at cost, oldest lots first; their purchase dates and basis carry over.
          </p>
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
