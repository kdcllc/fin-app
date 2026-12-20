import type { ReactNode } from "react";
import type { OverflowMenuItem } from "../../components";

export type EntityKind = "payee" | "account" | "category";

export const KIND_PLURAL: Record<EntityKind, string> = {
  payee: "payees",
  account: "accounts",
  category: "categories",
};

export const KIND_LABEL: Record<EntityKind, string> = {
  payee: "payee",
  account: "account",
  category: "category",
};

export const KIND_TITLE: Record<EntityKind, string> = {
  payee: "Payee",
  account: "Account",
  category: "Category",
};

export const READ_ONLY_TITLE = "This book is read-only.";

export function tableLabel(kind: EntityKind): string {
  return KIND_PLURAL[kind].replace(/^./, (c) => c.toUpperCase());
}

export type EntitySortKey = "name" | "total" | "count";

export const SORT_LABEL: Record<EntitySortKey, string> = {
  name: "Name",
  total: "Total",
  count: "Count",
};

/** One compact row of the list pane. */
export interface EntityListItem {
  id: number;
  name: string;
  /** Muted second line. */
  secondary: string;
  archived: boolean;
  /** Transactions in the period; null when the kind has no activity figures. */
  count: number | null;
  totalCents: number | null;
  /** Optional section header; consecutive items with the same group render under one header. */
  group?: string;
}

/** One collapsible group of a list; items belong to it through `EntityListItem.group`. */
export interface EntityGroupView {
  key: string;
  label: string;
  /** Categories in the group (before collapsing). */
  count: number;
  collapsed: boolean;
  onToggle: () => void;
  /** A button of the group's header. */
  action?: ReactNode;
  /** Shown when the group is open and has no items. */
  empty?: ReactNode;
}

/** Ticks on list rows. */
export interface EntityListChecks {
  checked: ReadonlySet<number>;
  onChange: (ids: Set<number>) => void;
  /** Rows that cannot be ticked (system categories). */
  isDisabled?: (id: number) => boolean;
}

/** What the details header offers for the selected entity. */
export interface EntityDetailsActions {
  primary: {
    label: string;
    ariaLabel: string;
    onClick: () => void;
    disabled?: boolean;
    title?: string;
  };
  menu: OverflowMenuItem[];
  /** Why actions are disabled, shown under the header; null when everything is available. */
  reason: string | null;
}

export type EntityEmptyMode = "no-entities" | "no-activity" | "no-match" | "all-hidden" | null;

export interface EntityDetailsInfo {
  id: number;
  name: string;
  /** Muted text next to the kind, for example "Closed". */
  badge: string | null;
  actions: EntityDetailsActions;
  /** One muted line under the summary, for example what still uses a payee. */
  note?: string | null;
}

/** Slot content a tab may pass to the details pane. */
export interface EntityDetailsSlots {
  /** The book is read-only: no ticks, moves or edits of transactions. */
  readOnly?: boolean;
  /** A transaction move or edit changed the book: reload the lists and counts. */
  onChanged?: () => void;
}
