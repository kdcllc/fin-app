/** Turns the ledger accounts into grouped options for the shared `Combobox`. */
import type { AccountType, LedgerAccount } from "../core";
import type { ComboboxOption } from "../components/Combobox";
import { accountPath } from "./register/helpers";

const GROUPS: { type: AccountType; label: string }[] = [
  { type: "INCOME", label: "Income" },
  { type: "EXPENSE", label: "Expenses" },
  { type: "ASSET", label: "Assets" },
  { type: "LIABILITY", label: "Liabilities" },
  { type: "EQUITY", label: "Equity" },
];

export interface AccountOptionsConfig {
  /** An account left out of the list (for example the one being edited). */
  excludeId?: number;
  /** Default `false`: archived accounts are left out. */
  includeArchived?: boolean;
}

export function accountOptions(
  accounts: LedgerAccount[],
  { excludeId, includeArchived = false }: AccountOptionsConfig = {},
): ComboboxOption[] {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const result: ComboboxOption[] = [];
  for (const group of GROUPS) {
    const rows = accounts
      .filter(
        (a) =>
          a.type === group.type &&
          !a.placeholder &&
          a.id !== excludeId &&
          (includeArchived || !a.archived),
      )
      .map((a) => ({ account: a, path: accountPath(a, byId) }))
      .sort((x, y) => x.path.localeCompare(y.path));
    for (const { account } of rows) {
      const parent = account.parent_id === null ? undefined : byId.get(account.parent_id);
      const option: ComboboxOption = { id: account.id, label: account.name, group: group.label };
      if (parent !== undefined && parent.parent_id !== null) {
        option.hint = accountPath(parent, byId);
      }
      result.push(option);
    }
  }
  return result;
}
