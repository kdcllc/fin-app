import { useMemo, useState } from "react";
import { Button, Checkbox, EmptyState } from "../../components";
import type { Category, LedgerAccount } from "../../core";
import type {
  CategoryGrouping,
  ModuleCategorySetting,
  ModuleCategoryTab,
  OpenPage,
} from "../../modules/types";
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
import {
  READ_ONLY_TITLE,
  tableLabel,
  type EntityDetailsInfo,
  type EntityGroupView,
  type EntityListItem,
} from "./entity-types";

interface CategoriesTabProps extends EntityTabCommon {
  categories: Category[];
  /** The Uncategorized system category, shown among the unsorted ones when groups are on. */
  uncategorized: LedgerAccount | null;
  activity: EntityActivityView;
  activeSettings: ReadonlyArray<ModuleCategorySetting>;
  settingLabels: Map<string, ReadonlyMap<number, string>>;
  /** What an active module adds: groups and actions. Null for one plain list. */
  moduleTab: ModuleCategoryTab | null;
  grouping: CategoryGrouping | null;
  /** Grouping is wanted but not loaded yet. */
  groupingLoading: boolean;
  /** Changes with every new category, so closed groups open again. */
  revealKey: number;
  onOpenPage?: OpenPage;
  showClosed: boolean;
  onShowClosed: (value: boolean) => void;
  showInactive: boolean;
  onShowInactive: (value: boolean) => void;
  onEdit: (category: Category) => void;
  onClose: (id: number) => void;
  onReopen: (id: number) => void;
  onDelete: (id: number, name: string) => void;
  onMerge: (ids: number[]) => void;
  /** The module changed categories: reload groups and lists. */
  onModuleChanged: () => void;
  /** Starter categories were created. */
  onCategoriesAdded: (message: string, createdIds: number[]) => void;
}

const SYSTEM_NOTE =
  "Uncategorized is a system category: it cannot be edited, merged or given a purpose, but its transactions can be moved.";

export function CategoriesTab(props: CategoriesTabProps) {
  const { categories, activity, activeSettings, settingLabels, showClosed, showInactive } = props;
  const { moduleTab, grouping, readOnly, uncategorized } = props;
  const grouped = moduleTab !== null && grouping !== null;
  const names = useMemo(() => new Map(categories.map((c) => [c.id, c.name])), [categories]);
  const closedCount = useMemo(() => categories.filter((c) => c.archived).length, [categories]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [checked, setChecked] = useState<ReadonlySet<number>>(new Set());
  const [seenReveal, setSeenReveal] = useState(props.revealKey);
  if (seenReveal !== props.revealKey) {
    setSeenReveal(props.revealKey);
    setCollapsed(new Set());
  }

  const scoped = useMemo<EntityListItem[]>(() => {
    const map = activity.map;
    if (!map) return [];
    const list = categories
      // The closed view lists only closed categories, with or without activity, in one flat list.
      .filter((c) =>
        showClosed ? c.archived : !c.archived && (grouped || map.has(c.id) || showInactive),
      )
      .map((c): EntityListItem => {
        const a = map.get(c.id) ?? null;
        const info = grouping?.rows.get(c.id);
        let secondary: string;
        if (info !== undefined) {
          secondary = [info.parentPath, info.line, c.archived ? "Closed" : null]
            .filter(Boolean)
            .join(" · ");
        } else {
          const settings = activeSettings
            .map((s) => settingLabels.get(s.id)?.get(c.id) ?? "")
            .filter((text) => text !== "");
          const parts = [
            c.parent_id === null ? null : names.get(c.parent_id),
            ...settings,
            c.archived ? "Closed" : null,
          ].filter(Boolean);
          secondary = parts.length > 0 ? parts.join(" · ") : "Top level";
        }
        return {
          id: c.id,
          name: c.name,
          secondary,
          archived: c.archived,
          count: a?.txCount ?? 0,
          totalCents: a?.totalCents ?? null,
          group: showClosed ? undefined : info?.groupKey,
        };
      });
    if (
      !showClosed &&
      grouped &&
      uncategorized !== null &&
      (map.has(uncategorized.id) || showInactive)
    ) {
      const a = map.get(uncategorized.id) ?? null;
      list.push({
        id: uncategorized.id,
        name: uncategorized.name,
        secondary: "System category",
        archived: false,
        count: a?.txCount ?? 0,
        totalCents: a?.totalCents ?? null,
        group: grouping.unsortedGroupKey,
      });
    }
    return list;
  }, [
    categories,
    activity.map,
    showClosed,
    showInactive,
    activeSettings,
    settingLabels,
    names,
    grouped,
    grouping,
    uncategorized,
  ]);

  const searching = props.query.trim() !== "";
  const groupLabels = useMemo(
    () => new Map((grouping?.groups ?? []).map((g) => [g.key, g.label])),
    [grouping],
  );

  // Search also matches the parent name, the setting text and the group, as the old columns did.
  const matched = useMemo(() => {
    const byId = new Map(categories.map((c) => [c.id, c]));
    return sortItems(
      scoped.filter((i) => {
        const c = byId.get(i.id);
        const info = grouping?.rows.get(i.id);
        return matchesSearch(props.query, [
          i.name,
          c && c.parent_id !== null ? names.get(c.parent_id) : null,
          info?.parentPath,
          info?.line,
          i.group === undefined ? null : groupLabels.get(i.group),
          ...activeSettings.map((s) => settingLabels.get(s.id)?.get(i.id) ?? null),
        ]);
      }),
      props.sortKey,
    );
  }, [
    scoped,
    categories,
    names,
    props.query,
    props.sortKey,
    activeSettings,
    settingLabels,
    grouping,
    groupLabels,
  ]);

  const addAction = (placement: "toolbar" | "group", groupKey: string | null) =>
    moduleTab !== null ? (
      <moduleTab.AddAction
        repos={props.repos}
        groupKey={groupKey}
        placement={placement}
        onOpenPage={props.onOpenPage}
        disabledReason={readOnly ? READ_ONLY_TITLE : undefined}
        onChanged={props.onCategoriesAdded}
      />
    ) : null;

  const groups = useMemo<EntityGroupView[] | undefined>(() => {
    if (!grouped || showClosed) return undefined;
    return [...grouping.groups]
      .sort((a, b) => a.rank - b.rank)
      .map((g) => ({
        key: g.key,
        label: g.label,
        count: matched.filter((i) => i.group === g.key).length,
        collapsed: !searching && collapsed.has(g.key),
        onToggle: () =>
          setCollapsed((current) => {
            const next = new Set(current);
            if (next.has(g.key)) next.delete(g.key);
            else next.add(g.key);
            return next;
          }),
        group: g,
      }))
      .filter((g) => !searching || g.count > 0)
      .map(({ group: g, ...view }) => ({
        ...view,
        action:
          g.canAdd && view.count > 0 ? (
            <span className="entity-list__group-action">{addAction("group", g.key)}</span>
          ) : undefined,
        empty: g.canAdd ? (
          <>
            <p>No categories yet.</p>
            {addAction("group", g.key)}
          </>
        ) : (
          <p>No categories.</p>
        ),
      }));
    // `addAction` only closes over props that change with these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [grouped, grouping, matched, searching, collapsed, moduleTab, readOnly, props.repos]);

  const hiddenGroups = new Set((groups ?? []).filter((g) => g.collapsed).map((g) => g.key));
  const items = matched.filter((i) => i.group === undefined || !hiddenGroups.has(i.group));

  const selected = categories.find((c) => c.id === props.selectedId) ?? null;
  const systemSelected =
    grouped && uncategorized !== null && props.selectedId === uncategorized.id
      ? uncategorized
      : null;
  const readOnlyTitle = readOnly ? READ_ONLY_TITLE : undefined;
  const details: EntityDetailsInfo | null = selected
    ? {
        id: selected.id,
        name: selected.name,
        badge: selected.archived ? "Closed" : null,
        actions: {
          primary: {
            label: "Edit",
            ariaLabel: `Edit ${selected.name}`,
            onClick: () => props.onEdit(selected),
            disabled: readOnly,
            title: readOnlyTitle,
          },
          menu: [
            {
              label: "Merge into…",
              onSelect: () => props.onMerge([selected.id]),
              disabled: readOnly || selected.archived,
              description: readOnly
                ? READ_ONLY_TITLE
                : selected.archived
                  ? "A closed category cannot be merged."
                  : undefined,
            },
            {
              label: selected.archived ? "Reopen" : "Close",
              onSelect: () =>
                selected.archived ? props.onReopen(selected.id) : props.onClose(selected.id),
              disabled: readOnly,
              description: readOnlyTitle,
            },
            {
              label: "Delete",
              tone: "danger",
              separatorBefore: true,
              onSelect: () => props.onDelete(selected.id, selected.name),
              disabled: readOnly,
              description: readOnlyTitle,
            },
          ],
          reason: readOnly ? READ_ONLY_TITLE : null,
        },
      }
    : systemSelected && {
        id: systemSelected.id,
        name: systemSelected.name,
        badge: "System",
        actions: {
          primary: {
            label: "Edit",
            ariaLabel: `Edit ${systemSelected.name}`,
            onClick: () => {},
            disabled: true,
            title: "Uncategorized is a system category.",
          },
          menu: [],
          reason: SYSTEM_NOTE,
        },
      };

  const checkedIds = useMemo(() => {
    const live = new Set(scoped.map((i) => i.id));
    return new Set([...checked].filter((id) => live.has(id) && id !== uncategorized?.id));
  }, [checked, scoped, uncategorized]);
  const count = checkedIds.size;

  const bar = readOnly ? null : (
    <div className="category-move-slot" role="region" aria-label="Selection">
      {count === 0 && (
        <span className="category-move-bar__hint">
          {moduleTab !== null
            ? "Tick categories to merge them or set their purpose."
            : "Tick categories to merge them."}
        </span>
      )}
      <div className="category-move-bar" hidden={count === 0}>
        <span className="category-move-bar__count" aria-live="polite">
          {count} selected
        </span>
        {moduleTab !== null && (
          <moduleTab.BulkAction
            repos={props.repos}
            accountIds={[...checkedIds]}
            onChanged={props.onModuleChanged}
          />
        )}
        <Button size="sm" onClick={() => props.onMerge([...checkedIds])}>
          Merge into…
        </Button>
        <Button size="sm" onClick={() => setChecked(new Set())}>
          Clear
        </Button>
      </div>
    </div>
  );

  return (
    <EntityWorkspace
      repos={props.repos}
      kind="category"
      period={props.period}
      slots={{ readOnly: props.readOnly, onChanged: props.onChanged }}
      details={details}
      list={{
        kind: "category",
        items,
        totalCount: scoped.length,
        query: props.query,
        onQuery: props.onQuery,
        selectedId: props.selectedId,
        onSelect: props.onSelect,
        newAction: (
          <EntityNewButton kind="category" onNew={props.onNew} readOnly={readOnly}>
            {addAction("toolbar", null)}
          </EntityNewButton>
        ),
        sort: {
          value: props.sortKey,
          options: ["name", "total", "count"],
          onChange: props.onSortKey,
        },
        filters: {
          count: (showClosed ? 1 : 0) + (!grouped && showInactive ? 1 : 0),
          children: (
            <>
              <Checkbox
                label={`Only closed categories (${closedCount})`}
                checked={showClosed}
                onChange={(event) => props.onShowClosed(event.currentTarget.checked)}
              />
              {grouped ? null : (
                <Checkbox
                  label="Show entities without activity"
                  checked={showInactive}
                  disabled={showClosed}
                  onChange={(event) => props.onShowInactive(event.currentTarget.checked)}
                />
              )}
            </>
          ),
        },
        title: `${tableLabel("category")} · ${props.periodLabel}`,
        busy: activity.loading && !!activity.map,
        loading: props.loading || props.groupingLoading || (activity.loading && !activity.map),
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
          hasEntities: categories.length > 0,
        }),
        emptyContent: showClosed ? (
          <EmptyState
            title="No closed categories."
            action={<Button onClick={() => props.onShowClosed(false)}>Show all categories</Button>}
          />
        ) : undefined,
        periodLabel: props.periodLabel,
        allTime: props.period.kind === "all",
        onShowAllTime: props.onShowAllTime,
        onNew: props.onNew,
        newDisabled: readOnly,
        newTitle: readOnlyTitle,
        groups,
        checks: readOnly
          ? undefined
          : {
              checked: checkedIds,
              onChange: setChecked,
              isDisabled: (id) => id === uncategorized?.id,
            },
        bar,
      }}
    />
  );
}
