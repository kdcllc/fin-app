/** Diff table for a change set; decision controls appear only for a staged set. */
import { Button, Money } from "../../components";
import type { ChangeDecision, ChangeItem } from "../../core";
import { dependsOnRejected } from "./chained";
import { describe, guardAmount, type ChangeNames } from "./names";

interface ItemTableProps {
  items: ChangeItem[];
  names: ChangeNames;
  /** Present for a staged set: current decision per item id. */
  decisions?: Map<number, ChangeDecision>;
  onDecide?: (itemId: number, decision: "accepted" | "rejected") => void;
  disabled?: boolean;
  staleIds?: number[];
}

export function ItemTable({
  items,
  names,
  decisions,
  onDecide,
  disabled,
  staleIds,
}: ItemTableProps) {
  const editable = decisions !== undefined && onDecide !== undefined;
  return (
    <div className="proposal-table-wrap" tabIndex={0} role="region" aria-label="Proposed changes">
      <table className="proposal-table">
        <thead>
          <tr>
            <th scope="col">Change</th>
            <th scope="col">Before</th>
            <th scope="col">After</th>
            {editable && <th scope="col">Decision</th>}
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            const d = describe(item, names);
            const amount = guardAmount(item);
            const decision = decisions?.get(item.id) ?? item.decision;
            const stale = staleIds?.includes(item.id) === true;
            const chained =
              stale && dependsOnRejected(item, items, (i) => decisions?.get(i.id) ?? i.decision);
            const name = `row ${item.seq}: ${d.label}`;
            return (
              <tr
                key={item.id}
                className={stale ? "proposal-row proposal-row--stale" : "proposal-row"}
              >
                <td>
                  {d.label}
                  {amount !== null && (
                    <>
                      {" "}
                      <Money cents={amount} />
                    </>
                  )}
                  {stale && (
                    <span className="proposal-stale">
                      {chained
                        ? " (depends on a rejected change)"
                        : " (changed since it was proposed)"}
                    </span>
                  )}
                </td>
                <td>{d.before}</td>
                <td>{d.after}</td>
                {editable && (
                  <td>
                    <div
                      className="proposal-decision"
                      role="group"
                      aria-label={`Decision for ${name}`}
                    >
                      <Button
                        size="sm"
                        variant={decision === "accepted" ? "primary" : "secondary"}
                        aria-pressed={decision === "accepted"}
                        aria-label={`Accept ${name}`}
                        disabled={disabled}
                        onClick={() => onDecide(item.id, "accepted")}
                      >
                        Accept
                      </Button>
                      <Button
                        size="sm"
                        variant={decision === "rejected" ? "danger" : "secondary"}
                        aria-pressed={decision === "rejected"}
                        aria-label={`Reject ${name}`}
                        disabled={disabled}
                        onClick={() => onDecide(item.id, "rejected")}
                      >
                        Reject
                      </Button>
                    </div>
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
