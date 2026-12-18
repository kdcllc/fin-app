/** Dashboard card: overdue bills and bills due in the next 14 days. */
import { useEffect, useState } from "react";
import { Button, Card, Money } from "../../components";
import { formatLocalIsoDate, type DueBill } from "../../core";
import type { ModuleSlotProps } from "../types";

const WINDOW_DAYS = 14;

interface DueState {
  overdue: DueBill[];
  soon: DueBill[];
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
  return next;
}

export function BillsDueCard({ repos, onOpenPage }: ModuleSlotProps) {
  const [due, setDue] = useState<DueState | null>(null);

  useEffect(() => {
    // Partial repository stubs (no bills tables) or any failure: show nothing, no error UI.
    if (!repos || !repos.bills) return;
    let cancelled = false;
    const now = new Date();
    const today = formatLocalIsoDate(now);
    const to = formatLocalIsoDate(addDays(now, WINDOW_DAYS));
    void Promise.all([repos.bills.listOverdue(today), repos.bills.listDue(today, to)])
      .then(([overdue, soon]) => {
        if (!cancelled) setDue({ overdue, soon });
      })
      .catch(() => {
        if (!cancelled) setDue(null);
      });
    return () => {
      cancelled = true;
    };
  }, [repos]);

  if (!repos || !repos.bills || due === null) return null;

  const rows: Array<{ bill: DueBill; overdue: boolean }> = [
    ...due.overdue.map((bill) => ({ bill, overdue: true })),
    ...due.soon.map((bill) => ({ bill, overdue: false })),
  ];

  return (
    <Card
      title="Bills due"
      actions={
        onOpenPage ? (
          <Button size="sm" onClick={() => onOpenPage("bills")}>
            Open Bills
          </Button>
        ) : undefined
      }
    >
      {rows.length === 0 ? (
        <p className="bills-due__empty">No bills are overdue or due in the next 14 days.</p>
      ) : (
        <ul className="bills-due__list" aria-label="Bills due">
          {rows.map(({ bill, overdue }) => (
            <li key={`${overdue ? "o" : "d"}-${bill.bill_id}`}>
              <button
                type="button"
                className="bills-due__row"
                onClick={() => onOpenPage?.("bills")}
              >
                <span className="bills-due__payee">{bill.payee_name}</span>
                {overdue ? <span className="bills-due__overdue">Overdue</span> : null}
                <span className="bills-due__amount">
                  {bill.amount_due_cents === null ? (
                    "Amount not set"
                  ) : (
                    <Money cents={bill.amount_due_cents} tone="none" />
                  )}
                </span>
                <span className="bills-due__date">Due {bill.due_date}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
