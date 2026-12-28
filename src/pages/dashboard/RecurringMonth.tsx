/** "Recurring bills this month": one list with each bill's status and how many are paid. */
import { Card, Money } from "../../components";
import type { RecurringDashboardItem, RecurringDashboardMonth } from "../../core";

export interface RecurringMonthProps {
  month: RecurringDashboardMonth | null;
  monthName: string;
}

type Status = "overdue" | "due" | "paid";

const LABEL: Record<Status, string> = { overdue: "Overdue", due: "Due", paid: "Paid" };

function amountOf(item: RecurringDashboardItem, status: Status) {
  if (
    status === "paid" &&
    item.amount_differs &&
    item.matched_amount_cents !== null &&
    item.expected_amount_cents !== null
  ) {
    return (
      <span>
        {"Paid "}
        <Money cents={item.matched_amount_cents} tone="none" />
        <span className="muted">{" · usually about "}</span>
        <Money cents={item.expected_amount_cents} tone="none" />
      </span>
    );
  }
  const cents = status === "paid" ? item.matched_amount_cents : item.expected_amount_cents;
  return cents === null ? (
    <span className="muted">Variable</span>
  ) : (
    <Money cents={cents} tone="none" />
  );
}

export function RecurringMonth({ month, monthName }: RecurringMonthProps) {
  const rows: Array<{ item: RecurringDashboardItem; status: Status }> =
    month === null
      ? []
      : [
          ...month.overdue.map((item) => ({ item, status: "overdue" as const })),
          ...month.due.map((item) => ({ item, status: "due" as const })),
          ...month.paid.map((item) => ({ item, status: "paid" as const })),
        ];
  const paid = month?.paid.length ?? 0;
  const total = rows.length;

  return (
    <Card title={`Recurring bills in ${monthName}`}>
      {month === null ? (
        <p className="muted">Loading…</p>
      ) : total === 0 ? (
        <p className="muted">No recurring bills fall in this month.</p>
      ) : (
        <>
          <div className="dash-progress">
            <span className="dash-progress__text">{`${paid} of ${total} paid`}</span>
            <progress
              className="dash-progress__bar"
              aria-label="Recurring bills paid"
              max={total}
              value={paid}
            />
          </div>
          <ul className="dash-recurring" aria-label="Recurring bills this month">
            {rows.map(({ item, status }) => (
              <li key={item.recurring_bill_id} className="dash-recurring__row" data-status={status}>
                <span className={`dashboard-badge dashboard-badge--${status}`}>
                  {LABEL[status]}
                </span>
                <span className="dash-recurring__payee" title={item.payee_name}>
                  {item.payee_name}
                </span>
                <span className="dash-recurring__date">{item.due_date}</span>
                <span className="dash-recurring__amount">{amountOf(item, status)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}
