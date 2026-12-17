import { useMemo } from "react";
import { Checkbox } from "../../components";
import type { Category, Payee } from "../../core";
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
  onEdit: (payee: Payee) => void;
  onArchive: (id: number) => void;
  onMerge: (payee: Payee) => void;
  onDelete: (id: number, name: string) => void;
}

export function PayeesTab(props: PayeesTabProps) {
  const { payees, categories, activity, showInactive } = props;
  const categoryNames = useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories]);

  const scoped = useMemo<EntityListItem[]>(() => {
    const map = activity.map;
    if (!map) return [];
    return payees
      .filter((p) => map.has(p.id) || showInactive)
      .map((p) => {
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
        };
      });
  }, [payees, activity.map, showInactive, categoryNames]);

  const items = useMemo(
    () =>
      sortItems(
        scoped.filter((i) => matchesSearch(props.query, [i.name])),
        props.sortKey,
      ),
    [scoped, props.query, props.sortKey],
  );

  const selected = payees.find((p) => p.id === props.selectedId) ?? null;
  const details: EntityDetailsInfo | null = selected && {
    id: selected.id,
    name: selected.name,
    badge: selected.archived ? "Archived" : null,
    actions: {
      primary: {
        label: "Edit",
        ariaLabel: `Edit ${selected.name}`,
        onClick: () => props.onEdit(selected),
      },
      menu: [
        ...(selected.archived
          ? []
          : [{ label: "Archive", onSelect: () => props.onArchive(selected.id) }]),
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
          count: showInactive ? 1 : 0,
          children: (
            <Checkbox
              label="Show entities without activity"
              checked={showInactive}
              onChange={(event) => props.onShowInactive(event.currentTarget.checked)}
            />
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
        periodLabel: props.periodLabel,
        allTime: props.period.kind === "all",
        onShowAllTime: props.onShowAllTime,
        onNew: props.onNew,
        newDisabled: false,
      }}
    />
  );
}
