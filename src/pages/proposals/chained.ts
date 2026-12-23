/** Items of one change set that act on the same split depend on the order they were proposed in. */
import type { ChangeItem } from "../../core";

/**
 * True when an earlier item (lower `seq`) of the same set acts on the same split and is rejected:
 * that item's change never happens, so this one no longer finds the value it was proposed from.
 * `decisionOf` gives the decision to use, so a choice made on screen counts before it is saved.
 */
export function dependsOnRejected(
  item: ChangeItem,
  items: readonly ChangeItem[],
  decisionOf: (item: ChangeItem) => ChangeItem["decision"] = (i) => i.decision,
): boolean {
  if (item.transaction_id === null) return false;
  return items.some(
    (other) =>
      other.id !== item.id &&
      other.seq < item.seq &&
      other.transaction_id === item.transaction_id &&
      other.split_index === item.split_index &&
      decisionOf(other) === "rejected",
  );
}
