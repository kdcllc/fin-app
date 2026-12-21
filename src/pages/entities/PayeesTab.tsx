import { useEffect, useMemo, useState } from "react";
import { Button, Checkbox, EmptyState } from "../../components";
import {
  duplicatePayeeGroups,
  payeeIsInUse,
  payeeUsageText,
  type Category,
  type Payee,
  type PayeeUsage,
} from "../../core";
import { EntityNewButton } from "./EntityNewButton";
import { EntityWorkspace } from "./EntityWorkspace";
import { ActivityBanner } from "./ActivityBanner";
import {
  emptyModeFor,
  sortItems,
  type EntityActivityView,
  type EntityTabCommon,
} from "./entity-list";
import { matchesSearch } from "./entity-search";
import { tableLabel, type EntityDetailsInfo, type EntityListItem } from "./entity-types";

interface PayeesTabProps extends EntityTabCommon {
  payees: Payee[];
  categories: Category[];
  activity: EntityActivityView;
  showInactive: boolean;
  onShowInactive: (value: boolean) => void;
  /** List only the archived payees (otherwise they are hidden). */
  showArchived: boolean;
  onShowArchived: (value: boolean) => void;
  /** List only active payees that share a name with another (copies to merge). */
  showDuplicates: boolean;
  onShowDuplicates: (value: boolean) => void;
  onEdit: (payee: Payee) => void;
  onArchive: (id: number) => void;
  onUnarchive: (id: number) => void;
  onMerge: (payee: Payee) => void;
  onDelete: (id: number, name: string) => void;
}

export function PayeesTab(props: PayeesTabProps) {
  const { payees, categories, activity, showInactive, showArchived, showDuplicates } = props;
  const categoryNames = useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories]);

  const duplicateGroups = useMemo(() => duplicatePayeeGroups(payees), [payees]);
  const archivedCount = useMemo(() => payees.filter((p) => p.archived).length, [payees]);

  const scoped = useMemo<EntityListItem[]>(() => {
    const map = activity.map;
    if (!map) return [];
    const item = (p: Payee, group?: string): EntityListItem => {
      const a = map.get(p.id) ?? null;
      const parts = [
        p.default_category_id === null ? null : categoryNames.get(p.default_category_id),
        p.archived ? "Archived" : null,
      ].filter(Boolean);
      return {
        id: p.id,
        name: p.name,
        secondary: parts.length > 0 ? parts.join(" · ") : "No default category",
        archived: p.archived,
        count: a?.txCount ?? 0,
        totalCents: a?.totalCents ?? null,
        ...(group === undefined ? {} : { group }),
      };
    };
    // Copies are listed whatever their activity: the unused copy is the one to merge away.
    if (showDuplicates) {
      return duplicateGroups.flatMap((group) =>
        group.map((p) => item(p, `${group[0].name} · ${group.length} copies`)),
      );
    }
    // Archived payees rarely have activity in the period: this view lists every one.
    if (showArchived) return payees.filter((p) => p.archived).map((p) => item(p));
    // A search looks through every active payee: one with no activity in the period (its
    // transactions are in another year, or were moved to another payee) must still be found.
    const searching = props.query.trim() !== "";
    return payees
      .filter((p) => !p.archived && (map.has(p.id) || showInactive || searching))
      .map((p) => item(p));
  }, [
    payees,
    activity.map,
    props.query,
    showInactive,
    showArchived,
    showDuplicates,
    duplicateGroups,
    categoryNames,
  ]);

  const items = useMemo(() => {
    const found = scoped.filter((i) => matchesSearch(props.query, [i.name]));
    // Copies stay together under their group header.
    return showDuplicates ? found : sortItems(found, props.sortKey);
  }, [scoped, props.query, props.sortKey, showDuplicates]);

  const selected = payees.find((p) => p.id === props.selectedId) ?? null;

  /** What still uses the selected payee; reloaded when the payee list is (after any change). */
  const [usage, setUsage] = useState<{ id: number; usage: PayeeUsage } | null>(null);
  const selectedId = selected?.id ?? null;
  useEffect(() => {
    if (selectedId === null) return;
    let live = true;
    props.repos.payees.usage(selectedId).then(
      (u) => {
        if (live) setUsage({ id: selectedId, usage: u });
      },
      () => {
        if (live) setUsage(null);
      },
    );
    return () => {
      live = false;
    };
  }, [props.repos, selectedId, payees]);
  const shownUsage = usage !== null && usage.id === selectedId ? usage.usage : null;
  const details: EntityDetailsInfo | null = selected && {
    id: selected.id,
    name: selected.name,
    badge: selected.archived ? "Archived" : null,
    note: shownUsage === null ? null : payeeUsageText(shownUsage),
    actions: {
      primary: {
        label: "Edit",
        ariaLabel: `Edit ${selected.name}`,
        onClick: () => props.onEdit(selected),
      },
      menu: [
        selected.archived
          ? { label: "Unarchive", onSelect: () => props.onUnarchive(selected.id) }
          : { label: "Archive", onSelect: () => props.onArchive(selected.id) },
        {
          label: "Merge into another payee",
          onSelect: () => props.onMerge(selected),
          disabled: selected.archived,
          description: selected.archived ? "An archived payee cannot be merged." : undefined,
        },
        {
          label: "Delete",
          tone: "danger" as const,
          separatorBefore: true,
          onSelect: () => props.onDelete(selected.id, selected.name),
          ...(shownUsage !== null && payeeIsInUse(shownUsage)
            ? { description: "Still in use: archive or merge it instead." }
            : {}),
        },
      ],
      reason: null,
    },
  };

  return (
    <EntityWorkspace
      repos={props.repos}
      kind="payee"
      period={props.period}
      slots={{ readOnly: props.readOnly, onChanged: props.onChanged }}
      details={details}
      list={{
        kind: "payee",
        items,
        totalCount: scoped.length,
        query: props.query,
        onQuery: props.onQuery,
        selectedId: props.selectedId,
        onSelect: props.onSelect,
        newAction: <EntityNewButton kind="payee" onNew={props.onNew} readOnly={props.readOnly} />,
        sort: {
          value: props.sortKey,
          options: ["name", "total", "count"],
          onChange: props.onSortKey,
        },
        filters: {
          count: (showInactive ? 1 : 0) + (showArchived ? 1 : 0) + (showDuplicates ? 1 : 0),
          children: (
            <>
              <Checkbox
                label="Show entities without activity"
                checked={showInactive}
                disabled={showDuplicates || showArchived}
                onChange={(event) => props.onShowInactive(event.currentTarget.checked)}
              />
              <Checkbox
                label={`Only archived payees (${archivedCount})`}
                checked={showArchived}
                onChange={(event) => props.onShowArchived(event.currentTarget.checked)}
              />
              <Checkbox
                label={`Only possible duplicates (${duplicateGroups.length})`}
                checked={showDuplicates}
                onChange={(event) => props.onShowDuplicates(event.currentTarget.checked)}
              />
            </>
          ),
        },
        title: `${tableLabel("payee")} · ${props.periodLabel}`,
        busy: activity.loading && !!activity.map,
        loading: props.loading || (activity.loading && !activity.map),
        loadError: props.loadError,
        onRetry: props.onRetry,
        banner: (
          <ActivityBanner loading={activity.loading && !!activity.map} error={activity.error} />
        ),
        emptyMode: emptyModeFor({
          loading: props.loading,
          loadError: props.loadError,
          activityBusy: activity.loading || activity.error !== null,
          total: scoped.length,
          query: props.query,
          hasEntities: payees.length > 0,
        }),
        emptyContent: showDuplicates ? (
          <EmptyState
            title="No possible duplicates."
            description="No two active payees share a name."
            action={<Button onClick={() => props.onShowDuplicates(false)}>Show all payees</Button>}
          />
        ) : showArchived ? (
          <EmptyState
            title="No archived payees."
            action={<Button onClick={() => props.onShowArchived(false)}>Show all payees</Button>}
          />
        ) : undefined,
        periodLabel: props.periodLabel,
        allTime: props.period.kind === "all",
        onShowAllTime: props.onShowAllTime,
        onNew: props.onNew,
        newDisabled: false,
      }}
    />
  );
}
