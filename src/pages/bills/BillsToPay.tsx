/**
 * "Bills to pay": overdue and due-soon statement bills (any year) and this month's unpaid
 * recurring bills, with what is left to pay. Shown above the Bills Grid and on the Payments
 * page. Money is integer cents.
 */
import { useState } from "react";
import { AlertTriangle, CalendarClock } from "lucide-react";
import { Button, Money } from "../../components";
import type { DueBill } from "../../core";
import { MONTH_NAMES_LONG, dueText } from "./bill-ui-helpers";
import { DUE_SOON_DAYS, type BillsToPayData, type RecurringToPay } from "./bills-to-pay-data";

/** Rows shown before "Show all". */
const FIRST_ROWS = 5;

export interface BillsToPayProps {
  /** From `useBillsToPay`; null while loading. */
  data: BillsToPayData | null;
  /** Opens a statement bill (its dialog has Find payment, files and the amount). */
  onOpenBill: (bill: DueBill) => void;
  /** Records a payment for a recurring bill (payee and expected amount filled in). */
  onRecordPayment: (item: RecurringToPay) => void;
  /** Visible label of a statement bill's action. */
  billActionLabel?: string;
  /** Shown when there is nothing to pay; without it the panel hides itself. */
  emptyText?: string;
}

function periodText(period: string): string {
  const [y, m] = period.split("-").map(Number);
  const name = MONTH_NAMES_LONG[m - 1];
  return name === undefined ? period : `${name.slice(0, 3)} ${y}`;
}

export function BillsToPay({
  data,
  onOpenBill,
  onRecordPayment,
  billActionLabel = "Open bill",
  emptyText,
}: BillsToPayProps) {
  const [showAll, setShowAll] = useState(false);
  if (data === null) return null;
  const rows = [...data.overdue, ...data.soon];
  if (rows.length === 0) {
    if (emptyText === undefined) return null;
    return (
      <section className="bills-to-pay" aria-labelledby="bills-to-pay-title">
        <header className="bills-to-pay__header">
          <h2 id="bills-to-pay-title" className="bills-to-pay__title">
            Bills to pay
          </h2>
        </header>
        <p className="bills-to-pay__summary">{emptyText}</p>
      </section>
    );
  }

  const shown = showAll ? rows : rows.slice(0, FIRST_ROWS);
  const summary = [
    data.overdue.length > 0 ? `${data.overdue.length} overdue` : null,
    data.soon.length > 0 ? `${data.soon.length} due in the next ${DUE_SOON_DAYS} days` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <section
      className="bills-to-pay"
      aria-labelledby="bills-to-pay-title"
      data-has-overdue={data.overdue.length > 0 || undefined}
    >
      <header className="bills-to-pay__header">
        <h2 id="bills-to-pay-title" className="bills-to-pay__title">
          Bills to pay
        </h2>
        <p className="bills-to-pay__summary">{summary}</p>
      </header>
      <ul className="bills-to-pay__list">
        {shown.map((item) => {
          const label = item.kind === "statement" ? billActionLabel : "Record payment";
          const name = `${item.payee_name} ${periodText(item.period)}`;
          return (
            <li
              key={item.key}
              className="bills-to-pay__row"
              data-overdue={item.overdue || undefined}
            >
              {item.overdue ? (
                <AlertTriangle className="bills-to-pay__icon" size={16} aria-hidden={true} />
              ) : (
                <CalendarClock className="bills-to-pay__icon" size={16} aria-hidden={true} />
              )}
              <span className="bills-to-pay__payee" title={item.payee_name}>
                {item.payee_name}
                <span className="bills-to-pay__period">
                  {` ${periodText(item.period)}${item.kind === "recurring" ? " · recurring" : ""}`}
                </span>
              </span>
              <span className="bills-to-pay__when">
                <span className="bills-to-pay__badge">{dueText(item, data.today)}</span>
                <span className="bills-to-pay__date">{` Due ${item.due_date}`}</span>
              </span>
              <span className="bills-to-pay__amount">
                {item.left_cents === null ? (
                  <span className="bills-to-pay__muted">Amount not set</span>
                ) : (
                  <>
                    {item.kind === "recurring" ? (
                      <span className="bills-to-pay__muted">about </span>
                    ) : null}
                    <Money cents={item.left_cents} tone="none" />
                    {item.partly_paid ? <span className="bills-to-pay__muted"> left</span> : null}
                  </>
                )}
              </span>
              <Button
                size="sm"
                aria-label={`${label}: ${name}`}
                onClick={() =>
                  item.kind === "statement" ? onOpenBill(item.bill) : onRecordPayment(item)
                }
              >
                {label}
              </Button>
            </li>
          );
        })}
      </ul>
      {rows.length > FIRST_ROWS ? (
        <Button size="sm" variant="ghost" onClick={() => setShowAll((v) => !v)}>
          {showAll ? "Show fewer" : `Show all ${rows.length}`}
        </Button>
      ) : null}
    </section>
  );
}
