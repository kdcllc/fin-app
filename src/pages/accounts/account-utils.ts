/** Pure helpers for the Accounts page (no React, no data access). */
import {
  ACCOUNT_VIEW_PRESETS,
  DEFAULT_ACCOUNT_VIEW_SORT,
  DatabaseLockedError,
  EntityInUseError,
  ForeignKeyViolationError,
  ValidationError,
  type AccountSubtype,
  type AccountType,
  type AccountViewCriteria,
  type AccountViewRef,
  type AccountViewSort,
  type AccountViewSortKey,
  type LedgerAccount,
  type SavedAccountView,
  type TaxLine,
} from "../../core";

export function toUiErrorMessage(error: unknown): string {
  if (error instanceof DatabaseLockedError) {
    return "Database is locked by another program — most likely an external SQLite tool has this book file open. Close it, then try again.";
  }
  if (
    error instanceof ValidationError ||
    error instanceof ForeignKeyViolationError ||
    error instanceof EntityInUseError
  ) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** `<form abbreviation> <line>` (e.g. "Sch A 8a"); forms without a line show the form name. */
export function taxLineShortLabel(taxLine: TaxLine): string {
  if (taxLine.line === null) return taxLine.form;
  return `${taxLine.form.replace(/^Schedule /, "Sch ")} ${taxLine.line}`;
}

export function taxLineOptionText(taxLine: TaxLine): string {
  return taxLine.line === null ? taxLine.label : `${taxLine.line} — ${taxLine.label}`;
}

export function isRoot(account: LedgerAccount): boolean {
  return account.parent_id === null;
}

export function isProtected(account: LedgerAccount): boolean {
  return isRoot(account) || account.system_role !== null;
}

export function describeSubtype(subtype: AccountSubtype | null): string {
  return subtype === null ? "" : subtype.replace("_", " ");
}

export const SUBTYPES_BY_TYPE: Partial<Record<AccountType, readonly AccountSubtype[]>> = {
  ASSET: ["bank", "cash", "savings"],
  LIABILITY: ["credit_card", "loan"],
};

export const TYPE_LABELS: Record<AccountType, string> = {
  ASSET: "Asset",
  LIABILITY: "Liability",
  INCOME: "Income",
  EXPENSE: "Expense",
  EQUITY: "Equity",
};

export const TYPE_FILTERS: ReadonlyArray<{ value: AccountType; label: string }> = (
  ["ASSET", "LIABILITY", "INCOME", "EXPENSE", "EQUITY"] as const
).map((value) => ({ value, label: TYPE_LABELS[value] }));

export const SUBTYPE_FILTERS: ReadonlyArray<{ value: AccountSubtype | "none"; label: string }> = [
  { value: "bank", label: "Bank" },
  { value: "cash", label: "Cash" },
  { value: "savings", label: "Savings" },
  { value: "credit_card", label: "Credit card" },
  { value: "loan", label: "Loan" },
  { value: "none", label: "No subtype" },
];

export const SORT_OPTIONS: ReadonlyArray<{ value: AccountViewSortKey; label: string }> = [
  { value: "tree", label: "Tree" },
  { value: "name", label: "Name" },
  { value: "balance", label: "Balance" },
  { value: "own", label: "Own balance" },
  { value: "type", label: "Type" },
  { value: "subtype", label: "Subtype" },
  { value: "last4", label: "Last 4" },
  { value: "reconciled", label: "Reconciled" },
];

export const TOTAL_LABELS: Record<AccountType, string> = {
  ASSET: "Assets",
  LIABILITY: "Liabilities",
  INCOME: "Income",
  EXPENSE: "Expenses",
  EQUITY: "Equity",
};

export const PRESET_ALL_REF: AccountViewRef = { kind: "preset", id: "all" };

export function refValue(ref: AccountViewRef): string {
  return `${ref.kind}:${ref.id}`;
}

export function parseRefValue(value: string): AccountViewRef | null {
  const [kind, id] = value.split(":");
  if (kind === "preset") {
    const found = ACCOUNT_VIEW_PRESETS.find((p) => p.id === id);
    return found ? { kind: "preset", id: found.id } : null;
  }
  if (kind === "saved" && Number.isSafeInteger(Number(id)))
    return { kind: "saved", id: Number(id) };
  return null;
}

export function cloneCriteria(criteria: AccountViewCriteria): AccountViewCriteria {
  return {
    ...criteria,
    types: [...criteria.types],
    subtypes: [...criteria.subtypes],
    accountIds: [...criteria.accountIds],
  };
}

export function toggled<T>(list: readonly T[], value: T, on: boolean): T[] {
  const without = list.filter((item) => item !== value);
  return on ? [...without, value] : without;
}

/** The stored definition of a view reference, or null when a saved view is missing. */
export function definitionOf(
  ref: AccountViewRef,
  saved: SavedAccountView[],
): { criteria: AccountViewCriteria; sort: AccountViewSort } | null {
  if (ref.kind === "preset") {
    const preset = ACCOUNT_VIEW_PRESETS.find((p) => p.id === ref.id);
    return preset ? { criteria: preset.criteria, sort: DEFAULT_ACCOUNT_VIEW_SORT } : null;
  }
  const view = saved.find((v) => v.id === ref.id);
  return view ? { criteria: view.criteria, sort: view.sort } : null;
}

export function accountPath(account: LedgerAccount, byId: Map<number, LedgerAccount>): string {
  const names: string[] = [];
  const seen = new Set<number>();
  let current: LedgerAccount | undefined = account;
  while (current !== undefined && !seen.has(current.id)) {
    seen.add(current.id);
    names.unshift(current.name);
    current = current.parent_id === null ? undefined : byId.get(current.parent_id);
  }
  return names.join(" : ");
}

/** The account and every descendant id (used to keep cycles out of the parent picker). */
export function descendantIds(accounts: LedgerAccount[], rootId: number): Set<number> {
  const ids = new Set<number>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const account of accounts) {
      if (account.parent_id !== null && ids.has(account.parent_id) && !ids.has(account.id)) {
        ids.add(account.id);
        grew = true;
      }
    }
  }
  return ids;
}

/**
 * Rows that are currently shown in a tree view (descendants of collapsed rows hidden) and the
 * ids that have children. Flat sorts show every row and have no parents.
 */
export function flattenVisible<R extends { account: { id: number }; depth: number }>(
  rows: readonly R[],
  collapsed: ReadonlySet<number>,
  treeMode: boolean,
): { visible: R[]; parents: Set<number> } {
  if (!treeMode) return { visible: [...rows], parents: new Set() };
  const parents = new Set<number>();
  const visible: R[] = [];
  let hideBelow: number | null = null;
  rows.forEach((row, index) => {
    if (hideBelow !== null) {
      if (row.depth > hideBelow) return;
      hideBelow = null;
    }
    visible.push(row);
    if ((rows[index + 1]?.depth ?? -1) > row.depth) {
      parents.add(row.account.id);
      if (collapsed.has(row.account.id)) hideBelow = row.depth;
    }
  });
  return { visible, parents };
}

export interface AccountFormState {
  name: string;
  parentId: string;
  subtype: string;
  last4: string;
  taxLineId: string;
}

export const EMPTY_FORM: AccountFormState = {
  name: "",
  parentId: "",
  subtype: "",
  last4: "",
  taxLineId: "",
};
