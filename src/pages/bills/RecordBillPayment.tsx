/**
 * Record a payment for a bill when there is no transaction to link (paid by check, cash, or
 * not imported yet): creates the payment with the payee's default category and links it to the
 * bill, both in one database transaction. Money is integer cents.
 */
import { useEffect, useState, type FormEvent } from "react";
import { Button, DateInput, Field, InlineAlert, Select, TextInput } from "../../components";
import {
  createManualPayment,
  localToday,
  resolvePayeeDefaults,
  type Account,
  type BillWithDetails,
  type Repositories,
} from "../../core";
import { parseCurrencyToCents } from "../../ui-format";

function centsText(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

/** What is still owed, when the bill has an amount due and something is left. */
function remainingCents(bill: BillWithDetails): number | null {
  if (bill.amount_due_cents === null) return null;
  const left = bill.amount_due_cents - bill.paid_cents;
  return left > 0 ? left : null;
}

export function RecordBillPayment({
  repos,
  bill,
  onRecorded,
}: {
  repos: Repositories;
  bill: BillWithDetails;
  /** After the payment was created and linked; `message` is for the page's status line. */
  onRecorded: (message: string) => void;
}) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [categoryId, setCategoryId] = useState<number | null>(null);
  const [accountId, setAccountId] = useState("");
  const [date, setDate] = useState(() => {
    const today = localToday();
    return bill.due_date !== null && bill.due_date < today ? bill.due_date : today;
  });
  const left = remainingCents(bill);
  const [amountText, setAmountText] = useState(left === null ? "" : centsText(left));
  const [memo, setMemo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([repos.accounts.list(), resolvePayeeDefaults(repos, bill.payee_id)])
      .then(([list, defaults]) => {
        if (cancelled) return;
        setAccounts(list);
        setCategoryId(defaults.category_id);
        if (defaults.account_id !== null && list.some((a) => a.id === defaults.account_id)) {
          setAccountId(String(defaults.account_id));
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos, bill.payee_id]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const cents = parseCurrencyToCents(amountText);
    if (cents === null || cents <= 0) {
      setError("Enter the amount paid, for example 45.67.");
      return;
    }
    if (accountId === "") {
      setError("Choose the account the bill was paid from.");
      return;
    }
    setBusy(true);
    try {
      await repos.withTransaction(async (tx) => {
        const payment = await createManualPayment(tx, {
          payee_id: bill.payee_id,
          account_id: Number(accountId),
          category_id: categoryId,
          date,
          amount_cents: cents,
          memo,
        });
        await tx.bills.linkPayment(bill.id, payment.id, cents, "manual");
      });
      onRecorded(`Payment of ${centsText(cents)} recorded and linked to the bill.`);
      setMemo("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="bills-panel-section" aria-label="Record payment">
      <h3 className="bills-panel-section__title">Record payment</h3>
      <p className="muted">
        No transaction to link? Record the payment here; it is added to the books and linked to this
        bill.
      </p>
      <form className="bills-record-payment" onSubmit={(e) => void submit(e)}>
        <Field label="Date">
          <DateInput value={date} onChange={setDate} />
        </Field>
        <Field label="Amount">
          <TextInput
            inputMode="decimal"
            placeholder="0.00"
            value={amountText}
            onChange={(e) => setAmountText(e.currentTarget.value)}
          />
        </Field>
        <Field label="Paid from">
          <Select value={accountId} onChange={(e) => setAccountId(e.currentTarget.value)}>
            <option value="">Choose an account</option>
            {accounts.map((a) => (
              <option key={a.id} value={String(a.id)}>
                {a.last4 ? `${a.name} (…${a.last4})` : a.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Memo (optional)">
          <TextInput value={memo} onChange={(e) => setMemo(e.currentTarget.value)} />
        </Field>
        <div className="entity-actions-cell">
          <Button type="submit" variant="primary" disabled={busy}>
            Record payment
          </Button>
        </div>
      </form>
      {error && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}
    </section>
  );
}
