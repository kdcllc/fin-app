/**
 * Dialog: record a contribution, mark an existing transaction as one, or edit a tag's kind and
 * tax year. Amounts are cents via `parseScaled(text, 100)`. Core warnings are handed back to the
 * page through `onSaved`; a save always closes the dialog.
 */
import { useEffect, useState } from "react";
import { Button, DateInput, Dialog, Field, Money, Select, TextInput } from "../../components";
import {
  allowedContributionKinds,
  localToday,
  recordContribution,
  tagContribution,
  updateContributionTag,
  type ContributionKind,
  type Repositories,
  type RetirementType,
} from "../../core";
import { errorText } from "./data";
import { parseScaled } from "./decimal";
import {
  CONTRIBUTION_KIND_LABELS,
  defaultTaxYear,
  listPostingAccounts,
  taxYearOptions,
  type AccountChoice,
} from "./retirement-labels";

export interface PlanAccountChoice {
  id: number;
  name: string;
  planType: RetirementType;
}

export type ContributionDialogMode =
  | { mode: "record"; accountId?: number }
  | {
      mode: "mark";
      transactionId: number;
      accountId: number;
      date: string;
      memo: string | null;
      amountCents: number;
    }
  | {
      mode: "edit";
      tagId: number;
      accountId: number;
      date: string;
      kind: ContributionKind;
      taxYear: number;
    };

export interface ContributionDialogProps {
  repos: Repositories;
  accounts: readonly PlanAccountChoice[];
  target: ContributionDialogMode;
  onClose: () => void;
  onSaved: (message: string, warnings: string[]) => void;
}

const TITLES = {
  record: "Record contribution",
  mark: "Mark as contribution",
  edit: "Edit contribution",
} as const;

export function ContributionDialog({
  repos,
  accounts,
  target,
  onClose,
  onSaved,
}: ContributionDialogProps) {
  const [accountId, setAccountId] = useState(
    String(
      target.mode === "record" ? (target.accountId ?? accounts[0]?.id ?? "") : target.accountId,
    ),
  );
  const [kindChoice, setKindChoice] = useState<ContributionKind | null>(
    target.mode === "edit" ? target.kind : null,
  );
  const [date, setDate] = useState(target.mode === "record" ? localToday() : target.date);
  const [amount, setAmount] = useState("");
  const [fromId, setFromId] = useState("");
  const [yearChoice, setYearChoice] = useState<number | null>(
    target.mode === "edit" ? target.taxYear : null,
  );
  const [memo, setMemo] = useState("");
  const [others, setOthers] = useState<AccountChoice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (target.mode !== "record") return;
    let cancelled = false;
    void listPostingAccounts(repos)
      .then((list) => {
        if (!cancelled) setOthers(list);
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos, target.mode]);

  const plan = accounts.find((a) => String(a.id) === accountId);
  const kinds = (plan === undefined ? [] : allowedContributionKinds(plan.planType)).filter(
    (k) => target.mode !== "record" || k !== "rollover_in",
  );
  const kind: ContributionKind | null =
    kindChoice !== null && kinds.includes(kindChoice) ? kindChoice : (kinds[0] ?? null);
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(date);
  const years = kind !== null && validDate ? taxYearOptions(kind, date) : [];
  const taxYear =
    yearChoice !== null && years.includes(yearChoice)
      ? yearChoice
      : kind !== null && validDate
        ? defaultTaxYear(kind, date)
        : null;

  async function save() {
    setBusy(true);
    setError(null);
    try {
      if (kind === null || taxYear === null) throw new Error("Choose an account, kind and date.");
      const accountIdNum = Number(accountId);
      if (target.mode === "record") {
        const result = await recordContribution(repos, {
          accountId: accountIdNum,
          kind,
          taxYear,
          date,
          amountCents: parseScaled(amount, 100),
          fromAccountId: fromId === "" ? undefined : Number(fromId),
          memo: memo.trim() === "" ? null : memo.trim(),
        });
        onSaved("Contribution recorded.", result.warnings);
      } else if (target.mode === "mark") {
        const result = await tagContribution(repos, {
          transactionId: target.transactionId,
          accountId: accountIdNum,
          kind,
          taxYear,
        });
        onSaved("Marked as a contribution.", result.warnings);
      } else {
        const result = await updateContributionTag(repos, target.tagId, { kind, taxYear });
        onSaved("Contribution updated.", result.warnings);
      }
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  const locked = target.mode !== "record";
  const fromChoices = others.filter((o) => o.id !== plan?.id);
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
        <Field label="Account">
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
        <Field label="Kind">
          <Select
            value={kind ?? ""}
            onChange={(e) => setKindChoice(e.target.value as ContributionKind)}
          >
            {kinds.map((k) => (
              <option key={k} value={k}>
                {CONTRIBUTION_KIND_LABELS[k]}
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
            <Field label="Amount" required>
              <TextInput
                autoComplete="off"
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
            </Field>
            <Field
              label="From account"
              required={kind !== "employer"}
              hint={
                kind === "employer"
                  ? "Leave blank to use the Employer Contributions income account."
                  : undefined
              }
            >
              <Select value={fromId} onChange={(e) => setFromId(e.target.value)}>
                <option value="">
                  {kind === "employer"
                    ? "Employer Contributions income account"
                    : "Choose an account"}
                </option>
                {fromChoices.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </Select>
            </Field>
          </>
        )}
        <Field label="Tax year">
          <Select value={taxYear ?? ""} onChange={(e) => setYearChoice(Number(e.target.value))}>
            {years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </Select>
        </Field>
        {target.mode === "record" && (
          <Field label="Memo">
            <TextInput autoComplete="off" value={memo} onChange={(e) => setMemo(e.target.value)} />
          </Field>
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
