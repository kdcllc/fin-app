/**
 * Dialog: record a withdrawal, mark an existing transaction as one, edit a tag's type, or record
 * a rollover between two retirement accounts (cash or shares). Amounts are cents via
 * `parseScaled(text, 100)`; share quantities use the commodity's scale.
 */
import { useEffect, useState } from "react";
import { Button, DateInput, Dialog, Field, Money, Select, TextInput } from "../../components";
import {
  localToday,
  recordDistribution,
  recordRollover,
  tagDistribution,
  updateDistributionTag,
  type DistributionKind,
  type InvestmentTaxTreatment,
  type Repositories,
} from "../../core";
import type { PlanAccountChoice } from "./ContributionDialog";
import { errorText, listHoldings, type HoldingChoice } from "./data";
import { parseScaled } from "./decimal";
import {
  DISTRIBUTION_KIND_LABELS,
  listPostingAccounts,
  type AccountChoice,
} from "./retirement-labels";

export type WithdrawalDialogMode =
  | { mode: "record"; accountId?: number }
  | { mode: "rollover"; accountId?: number }
  | {
      mode: "mark";
      transactionId: number;
      accountId: number;
      date: string;
      memo: string | null;
      amountCents: number;
    }
  | { mode: "edit"; tagId: number; accountId: number; date: string; kind: DistributionKind };

export interface WithdrawalPlanChoice extends PlanAccountChoice {
  treatment: InvestmentTaxTreatment;
}

export interface WithdrawalDialogProps {
  repos: Repositories;
  accounts: readonly WithdrawalPlanChoice[];
  target: WithdrawalDialogMode;
  onClose: () => void;
  onSaved: (message: string, warnings: string[]) => void;
}

const TITLES = {
  record: "Record withdrawal",
  rollover: "Rollover",
  mark: "Mark as withdrawal",
  edit: "Edit withdrawal",
} as const;

const RECORD_KINDS: readonly DistributionKind[] = ["qualified", "early", "rmd"];
const ALL_KINDS: readonly DistributionKind[] = ["qualified", "early", "rmd", "rollover"];

export function WithdrawalDialog({
  repos,
  accounts,
  target,
  onClose,
  onSaved,
}: WithdrawalDialogProps) {
  const [accountId, setAccountId] = useState(
    String(
      target.mode === "record" || target.mode === "rollover"
        ? (target.accountId ?? accounts[0]?.id ?? "")
        : target.accountId,
    ),
  );
  const [toRollId, setToRollId] = useState("");
  const [kind, setKind] = useState<DistributionKind>(
    target.mode === "edit" ? target.kind : "qualified",
  );
  const [date, setDate] = useState(
    target.mode === "record" || target.mode === "rollover" ? localToday() : target.date,
  );
  const [amount, setAmount] = useState("");
  const [toId, setToId] = useState("");
  const [withheld, setWithheld] = useState("");
  const [withholdId, setWithholdId] = useState("");
  const [memo, setMemo] = useState("");
  const [rollKind, setRollKind] = useState<"cash" | "shares">("cash");
  const [holdingId, setHoldingId] = useState("");
  const [shares, setShares] = useState("");
  const [others, setOthers] = useState<AccountChoice[]>([]);
  const [holdings, setHoldings] = useState<HoldingChoice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (target.mode !== "record" && target.mode !== "rollover") return;
    let cancelled = false;
    void Promise.all([listPostingAccounts(repos), listHoldings(repos)])
      .then(([list, held]) => {
        if (cancelled) return;
        setOthers(list);
        setHoldings(held);
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos, target.mode]);

  const from = accounts.find((a) => String(a.id) === accountId);
  // A rollover keeps the tax treatment, and an HSA only goes to another HSA.
  const partners = accounts.filter(
    (a) =>
      from !== undefined &&
      a.id !== from.id &&
      a.treatment === from.treatment &&
      (a.planType === "hsa") === (from.planType === "hsa"),
  );
  const partnerId = partners.some((p) => String(p.id) === toRollId)
    ? toRollId
    : String(partners[0]?.id ?? "");
  const ownHoldings = holdings.filter((h) => String(h.brokerageId) === accountId);
  const holding = ownHoldings.find((h) => String(h.account.id) === holdingId) ?? ownHoldings[0];

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const fromAccountId = Number(accountId);
      if (target.mode === "rollover") {
        const base = { fromAccountId, toAccountId: Number(partnerId), date };
        let rolled;
        if (rollKind === "cash") {
          rolled = await recordRollover(repos, {
            ...base,
            cash: { amountCents: parseScaled(amount, 100) },
          });
        } else {
          if (holding === undefined) throw new Error("Choose a holding.");
          rolled = await recordRollover(repos, {
            ...base,
            inKind: {
              holdingAccountId: holding.account.id,
              quantity: parseScaled(shares, holding.commodity.quantity_scale),
            },
          });
        }
        onSaved("Rollover recorded.", rolled.warnings);
      } else if (target.mode === "record") {
        const cents = (text: string) => (text.trim() === "" ? 0 : parseScaled(text, 100));
        const withheldCents = cents(withheld);
        const result = await recordDistribution(repos, {
          accountId: fromAccountId,
          kind,
          date,
          grossCents: parseScaled(amount, 100),
          toAccountId: Number(toId),
          withholdingCents: withheldCents,
          withholdingAccountId: withholdId === "" ? undefined : Number(withholdId),
          memo: memo.trim() === "" ? null : memo.trim(),
        });
        onSaved("Withdrawal recorded.", result.warnings);
      } else if (target.mode === "mark") {
        const result = await tagDistribution(repos, {
          transactionId: target.transactionId,
          accountId: fromAccountId,
          kind,
        });
        onSaved("Marked as a withdrawal.", result.warnings);
      } else {
        await updateDistributionTag(repos, target.tagId, { kind });
        onSaved("Withdrawal updated.", []);
      }
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  const locked = target.mode === "mark" || target.mode === "edit";
  const kinds = target.mode === "record" ? RECORD_KINDS : ALL_KINDS;
  const outside = others.filter((o) => o.id !== from?.id);
  return (
    <Dialog
      open
      title={TITLES[target.mode]}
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
        <Field label={target.mode === "rollover" ? "From account" : "Account"}>
          <Select
            value={accountId}
            disabled={locked}
            onChange={(e) => setAccountId(e.target.value)}
          >
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
        </Field>
        {target.mode === "rollover" ? (
          <>
            <Field label="To account">
              <Select value={partnerId} onChange={(e) => setToRollId(e.target.value)}>
                {partners.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Date" required>
              <DateInput value={date} onChange={setDate} />
            </Field>
            <Field label="Move">
              <Select
                value={rollKind}
                onChange={(e) => setRollKind(e.target.value as "cash" | "shares")}
              >
                <option value="cash">Cash</option>
                <option value="shares">Shares</option>
              </Select>
            </Field>
            {rollKind === "cash" ? (
              <Field label="Amount" required>
                <TextInput
                  autoComplete="off"
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
              </Field>
            ) : (
              <>
                <Field label="Holding">
                  <Select
                    value={holding === undefined ? "" : String(holding.account.id)}
                    onChange={(e) => setHoldingId(e.target.value)}
                  >
                    {ownHoldings.map((h) => (
                      <option key={h.account.id} value={h.account.id}>
                        {h.commodity.symbol ?? h.commodity.name}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Shares" required>
                  <TextInput
                    autoComplete="off"
                    inputMode="decimal"
                    value={shares}
                    onChange={(e) => setShares(e.target.value)}
                  />
                </Field>
              </>
            )}
            <p className="investments-note">
              A rollover is not income and does not count toward a limit.
            </p>
          </>
        ) : (
          <>
            <Field label="Type">
              <Select value={kind} onChange={(e) => setKind(e.target.value as DistributionKind)}>
                {kinds.map((k) => (
                  <option key={k} value={k}>
                    {DISTRIBUTION_KIND_LABELS[k]}
                  </option>
                ))}
              </Select>
            </Field>
            {target.mode === "mark" ? (
              <p className="investments-meta">
                {target.date} · {target.memo ?? "No memo"} · <Money cents={target.amountCents} />
              </p>
            ) : target.mode === "edit" ? (
              <p className="investments-meta">Dated {target.date}</p>
            ) : (
              <>
                <Field label="Date" required>
                  <DateInput value={date} onChange={setDate} />
                </Field>
                <Field label="Gross amount" required>
                  <TextInput
                    autoComplete="off"
                    inputMode="decimal"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                  />
                </Field>
                <Field label="To account" required>
                  <Select value={toId} onChange={(e) => setToId(e.target.value)}>
                    <option value="">Choose an account</option>
                    {outside.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Tax withheld">
                  <TextInput
                    autoComplete="off"
                    inputMode="decimal"
                    value={withheld}
                    onChange={(e) => setWithheld(e.target.value)}
                  />
                </Field>
                <Field label="Withheld amount goes to" hint="Required when tax is withheld.">
                  <Select value={withholdId} onChange={(e) => setWithholdId(e.target.value)}>
                    <option value="">Choose an account</option>
                    {outside.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Memo">
                  <TextInput
                    autoComplete="off"
                    value={memo}
                    onChange={(e) => setMemo(e.target.value)}
                  />
                </Field>
              </>
            )}
          </>
        )}
        {error !== null && (
          <p className="investments-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
