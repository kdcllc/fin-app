/** Link a payee's bills of one year to a policy, or unlink them. */
import { useEffect, useState } from "react";
import { Button, Field, InlineAlert, Select, TextInput } from "../../components";
import {
  formatLocalIsoDate,
  type BillWithDetails,
  type InsurancePolicy,
  type Payee,
  type Repositories,
} from "../../core";

export function PremiumBills({
  repos,
  policy,
  payees,
  onChanged,
}: {
  repos: Repositories;
  policy: InsurancePolicy;
  payees: Payee[];
  onChanged: () => void;
}) {
  const [payeeId, setPayeeId] = useState(policy.payee_id === null ? "" : String(policy.payee_id));
  const [year, setYear] = useState(() => formatLocalIsoDate(new Date()).slice(0, 4));
  const [bills, setBills] = useState<BillWithDetails[]>([]);
  const [error, setError] = useState<string | null>(null);

  const [tick, setTick] = useState(0);

  useEffect(() => {
    const y = Number(year);
    if (payeeId === "" || !Number.isInteger(y)) return;
    let cancelled = false;
    void repos.bills
      .listForYear(y)
      .then((all) => {
        if (!cancelled) setBills(all.filter((b) => b.payee_id === Number(payeeId)));
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "Bills could not be loaded.");
      });
    return () => {
      cancelled = true;
    };
  }, [repos, payeeId, year, tick]);

  async function toggle(bill: BillWithDetails): Promise<void> {
    setError(null);
    try {
      await repos.insurance.linkBill(
        bill.id,
        bill.insurance_policy_id === policy.id ? null : policy.id,
      );
      setTick((n) => n + 1);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "The link could not be changed.");
    }
  }

  return (
    <section className="insurance-premiums" aria-label="Premium bills">
      <h3>Premium bills</h3>
      <Field label="Premium payee">
        <Select value={payeeId} onChange={(e) => setPayeeId(e.target.value)}>
          <option value="">Choose a payee</option>
          {payees.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Year">
        <TextInput value={year} inputMode="numeric" onChange={(e) => setYear(e.target.value)} />
      </Field>
      {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
      {payeeId !== "" && Number.isInteger(Number(year)) && bills.length === 0 ? (
        <p>No bills for this payee in {year}.</p>
      ) : null}
      <ul className="insurance-premiums__list">
        {bills.map((bill) => {
          const linked = bill.insurance_policy_id === policy.id;
          return (
            <li key={bill.id}>
              <span>{bill.period}</span>
              <span>{linked ? "Linked to this policy" : "Not linked"}</span>
              <Button size="sm" onClick={() => void toggle(bill)}>
                {linked ? `Unlink ${bill.period}` : `Link ${bill.period}`}
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
