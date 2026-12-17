import type { EntityActivity, EntityPeriod, Repositories } from "../../core";
import type { EntityEmptyMode, EntityListItem, EntitySortKey } from "./entity-types";

export const ALL_TIME: EntityPeriod = { kind: "all" };

/** Props every tab receives from the page shell. */
export interface EntityTabCommon {
  repos: Repositories;
  period: EntityPeriod;
  periodLabel: string;
  onShowAllTime: () => void;
  /** The entity lists are loading or reloading. */
  loading: boolean;
  loadError: string | null;
  onRetry: () => void;
  readOnly: boolean;
  query: string;
  onQuery: (value: string) => void;
  selectedId: number | null;
  onSelect: (id: number) => void;
  sortKey: EntitySortKey;
  onSortKey: (key: EntitySortKey) => void;
  onNew: () => void;
  /** A transaction move or edit changed the book: reload the lists and counts. */
  onChanged?: () => void;
}

/** Activity state for the period-scoped tabs. */
export interface EntityActivityView {
  map: Map<number, EntityActivity> | undefined;
  loading: boolean;
  error: string | null;
}

export function sortItems(items: EntityListItem[], key: EntitySortKey): EntityListItem[] {
  const byName = (a: EntityListItem, b: EntityListItem) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  return [...items].sort((a, b) => {
    if (key === "total") return (b.totalCents ?? 0) - (a.totalCents ?? 0) || byName(a, b);
    if (key === "count") return (b.count ?? 0) - (a.count ?? 0) || byName(a, b);
    return byName(a, b);
  });
}

/** Why the filtered list is empty, so the pane can explain it. */
export function emptyModeFor(args: {
  loading: boolean;
  loadError: string | null;
  activityBusy: boolean;
  total: number;
  query: string;
  hasEntities: boolean;
}): EntityEmptyMode {
  if (args.loading || args.loadError || args.activityBusy) return null;
  if (args.total === 0) return args.hasEntities ? "no-activity" : "no-entities";
  return args.query.trim() !== "" ? "no-match" : null;
}
