/** Status text + icon for a bill month (never colour alone). */
import { Money } from "../../components";
import type { BillMonthStatus } from "../../core";
import { STATUS_ICON, STATUS_LABEL } from "./bill-ui-helpers";

export function BillStatusMarker({ status }: { status: BillMonthStatus }) {
  const docs =
    status.documentCounts.statement + status.documentCounts.payment + status.documentCounts.other;
  return (
    <span className={`bills-status bills-status--${status.status}`}>
      <span aria-hidden="true">{STATUS_ICON[status.status]}</span>
      <span className="bills-status__label">{STATUS_LABEL[status.status]}</span>
      {status.amountDueCents !== null && (
        <>
          {" "}
          <Money cents={status.amountDueCents} />
        </>
      )}
      {status.statementDate ? (
        <span className="bills-status__docs">{` ${status.statementDate}`}</span>
      ) : null}
      <span className="bills-status__docs">{` ${docs} ${docs === 1 ? "doc" : "docs"}`}</span>
    </span>
  );
}
