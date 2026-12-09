/** Name lookups for `describeChangeItem`, loaded through the core repositories. */
import { describeChangeItem, type ChangeItem, type Repositories } from "../../core";

export interface ChangeNames {
  accounts: Map<number, string>;
  payees: Map<number, string>;
  taxLines: Map<number, string>;
}

export async function loadChangeNames(repos: Repositories): Promise<ChangeNames> {
  const [tree, payees, taxLines] = await Promise.all([
    repos.agentQueries.accountTree(),
    repos.payees.list({ includeArchived: true }),
    repos.taxLines.list({ includeArchived: true }),
  ]);
  return {
    accounts: new Map(tree.map((n) => [n.id, n.path])),
    payees: new Map(payees.map((p) => [p.id, p.name])),
    taxLines: new Map(taxLines.map((l) => [l.id, l.label])),
  };
}

export const describe = (item: ChangeItem, names: ChangeNames) => describeChangeItem(item, names);

/** The split amount recorded in an item's guard (integer cents), when it has one. */
export function guardAmount(item: ChangeItem): number | null {
  const guard = (item.before as { guard?: { amount_cents?: unknown } }).guard;
  return guard !== undefined && typeof guard.amount_cents === "number" ? guard.amount_cents : null;
}
