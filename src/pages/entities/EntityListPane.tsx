import { useId, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { Button, EmptyState, Money, Select, Skeleton, Spinner } from "../../components";
import { EntityFilters } from "./EntityFilters";
import { EntitySearchBox } from "./EntitySearchBox";
import {
  KIND_LABEL,
  KIND_PLURAL,
  SORT_LABEL,
  tableLabel,
  type EntityEmptyMode,
  type EntityGroupView,
  type EntityListChecks,
  type EntityKind,
  type EntityListItem,
  type EntitySortKey,
} from "./entity-types";

export interface EntityListPaneProps {
  kind: EntityKind;
  /** Already searched, filtered, sorted and (optionally) grouped. */
  items: EntityListItem[];
  /** Size of the unsearched list, for "N of M". */
  totalCount: number;
  query: string;
  onQuery: (value: string) => void;
  selectedId: number | null;
  /** Arrow keys, Home and End: select without leaving the list. */
  onSelect: (id: number) => void;
  /** Click or Enter on a row; Enter also asks for focus in the details. */
  onActivate: (id: number, focusDetails: boolean) => void;
  /** Double-click on a row: opens the edit dialog. */
  onOpen: (id: number) => void;
  /** The New button (a Toolbar). */
  newAction: ReactNode;
  sort: { value: EntitySortKey; options: EntitySortKey[]; onChange: (key: EntitySortKey) => void };
  /** Content of the Filters disclosure; `count` is the number of filters that are on. */
  filters: { count: number; children: ReactNode } | null;
  /** Heading of the list, for example "Payees · 2026". */
  title: string;
  loading: boolean;
  /** Rows are shown but a newer period is still loading. */
  busy: boolean;
  loadError: string | null;
  onRetry: () => void;
  /** Activity loading or error line above the rows. */
  banner?: ReactNode;
  emptyMode: EntityEmptyMode;
  periodLabel: string;
  allTime: boolean;
  onShowAllTime: () => void;
  onNew: () => void;
  newDisabled: boolean;
  newTitle?: string;
  /** For `all-hidden`: shows the closed entities that the list hides. */
  onShowHidden?: () => void;
  /** Collapsible groups with their own headers; items name their group in `group`. */
  groups?: EntityGroupView[];
  /** A tick on every row (except the disabled ones). */
  checks?: EntityListChecks;
  /** Between the header and the rows, for example the selection bar. */
  bar?: ReactNode;
  /** Replaces the usual empty message (except "no match"), for example in a special view. */
  emptyContent?: ReactNode;
}

function EmptyContent(props: EntityListPaneProps) {
  const { kind, emptyMode, periodLabel, allTime, query } = props;
  if (props.emptyContent && emptyMode !== "no-match") return <>{props.emptyContent}</>;
  if (emptyMode === "no-activity") {
    return (
      <EmptyState
        title={
          allTime
            ? `No ${KIND_PLURAL[kind]} with transactions.`
            : `No ${KIND_PLURAL[kind]} with transactions in ${periodLabel}.`
        }
        action={allTime ? undefined : <Button onClick={props.onShowAllTime}>Show all time</Button>}
      />
    );
  }
  if (emptyMode === "all-hidden") {
    return (
      <EmptyState
        title={`Every ${KIND_LABEL[kind]} is closed and hidden.`}
        action={
          props.onShowHidden ? (
            <Button onClick={props.onShowHidden}>{`Show closed ${KIND_PLURAL[kind]}`}</Button>
          ) : undefined
        }
      />
    );
  }
  if (emptyMode === "no-match") {
    return (
      <EmptyState
        title={`No ${KIND_PLURAL[kind]} match “${query}”`}
        action={<Button onClick={() => props.onQuery("")}>Clear search</Button>}
      />
    );
  }
  return (
    <EmptyState
      title={`No ${KIND_PLURAL[kind]} yet.`}
      description={`Create your first ${KIND_LABEL[kind]} to get started.`}
      action={
        <Button
          variant="primary"
          onClick={props.onNew}
          disabled={props.newDisabled}
          title={props.newTitle}
        >
          {`New ${KIND_LABEL[kind]}`}
        </Button>
      }
    />
  );
}

/** The compact, keyboard-driven list (one listbox pattern for every tab). */
export function EntityListPane(props: EntityListPaneProps) {
  const { kind, items, selectedId, loading, loadError } = props;
  const uid = useId();
  const label = tableLabel(kind);
  const tabbableId =
    selectedId !== null && items.some((i) => i.id === selectedId) ? selectedId : items[0]?.id;

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>, index: number) {
    if (event.target !== event.currentTarget) return;
    const item = items[index];
    let next: number;
    switch (event.key) {
      case "ArrowDown":
        next = Math.min(items.length - 1, index + 1);
        break;
      case "ArrowUp":
        next = Math.max(0, index - 1);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = items.length - 1;
        break;
      case "Enter":
        event.preventDefault();
        props.onActivate(item.id, true);
        return;
      case " ":
        event.preventDefault();
        if (event.shiftKey && props.checks !== undefined) {
          if (props.checks.isDisabled?.(item.id) !== true) {
            toggleCheck(item.id, !props.checks.checked.has(item.id));
          }
          return;
        }
        props.onSelect(item.id);
        return;
      default:
        return;
    }
    event.preventDefault();
    const options = event.currentTarget
      .closest('[role="listbox"]')
      ?.querySelectorAll<HTMLElement>('[role="option"]');
    options?.[next]?.focus();
    props.onSelect(items[next].id);
  }

  function toggleCheck(id: number, on: boolean) {
    if (props.checks === undefined) return;
    const next = new Set(props.checks.checked);
    if (on) next.add(id);
    else next.delete(id);
    props.checks.onChange(next);
  }

  function renderOption(item: EntityListItem, index: number) {
    const nameId = `${uid}-n${item.id}`;
    const subId = `${uid}-s${item.id}`;
    const figId = `${uid}-f${item.id}`;
    const selected = item.id === selectedId;
    return (
      <div
        key={item.id}
        role="option"
        aria-selected={selected}
        aria-labelledby={nameId}
        aria-describedby={`${subId} ${figId}`}
        tabIndex={item.id === tabbableId ? 0 : -1}
        title={item.name}
        className={`entity-row${selected ? " entity-row--selected" : ""}${
          item.archived ? " entity-row--closed" : ""
        }`}
        onClick={() => props.onActivate(item.id, false)}
        onDoubleClick={() => props.onOpen(item.id)}
        onKeyDown={(event) => onKeyDown(event, index)}
      >
        {props.checks !== undefined && (
          <input
            type="checkbox"
            className="entity-row__check"
            tabIndex={-1}
            aria-label={`Select ${item.name}`}
            checked={props.checks.checked.has(item.id)}
            disabled={props.checks.isDisabled?.(item.id) === true}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onChange={(event) => toggleCheck(item.id, event.currentTarget.checked)}
          />
        )}
        <span className="entity-row__main">
          <span id={nameId} className="entity-row__name">
            {item.name}
          </span>
          <span id={subId} className="entity-row__sub">
            {item.secondary}
          </span>
        </span>
        <span id={figId} className="entity-row__figures">
          {item.count !== null && (
            <span className="entity-row__count">
              {item.count === 0 ? (
                <span className="entity-no-activity">No activity</span>
              ) : (
                `${item.count} tx`
              )}
            </span>
          )}
          {item.totalCents !== null && item.count !== 0 && (
            <span className="entity-row__total">
              <Money cents={item.totalCents} />
            </span>
          )}
        </span>
      </div>
    );
  }

  const rows: ReactNode[] = [];
  if (props.groups !== undefined) {
    const indexOf = new Map(items.map((item, index) => [item.id, index]));
    for (const group of props.groups) {
      const inGroup = items.filter((item) => item.group === group.key);
      rows.push(
        <div key={`g-${group.key}`} role="presentation" className="entity-list__group">
          <button
            type="button"
            className="entity-list__group-toggle"
            aria-expanded={!group.collapsed}
            onClick={group.onToggle}
          >
            {group.collapsed ? (
              <ChevronRight size={14} aria-hidden="true" />
            ) : (
              <ChevronDown size={14} aria-hidden="true" />
            )}
            <span>{group.label}</span>
            <span className="entity-list__group-count">{group.count}</span>
          </button>
          {group.action}
        </div>,
      );
      if (group.collapsed) continue;
      for (const item of inGroup) rows.push(renderOption(item, indexOf.get(item.id) as number));
      if (inGroup.length === 0 && group.empty !== undefined) {
        rows.push(
          <div key={`e-${group.key}`} role="presentation" className="entity-list__group-empty">
            {group.empty}
          </div>,
        );
      }
    }
  } else {
    let lastGroup: string | undefined;
    items.forEach((item, index) => {
      if (item.group !== undefined && item.group !== lastGroup) {
        rows.push(
          <div key={`g-${item.group}`} role="presentation" className="entity-list__group">
            {item.group}
          </div>,
        );
      }
      lastGroup = item.group;
      rows.push(renderOption(item, index));
    });
  }

  const showSkeleton = loading && items.length === 0;
  const grouped = props.groups !== undefined && props.groups.length > 0;
  const showEmpty =
    !loading && !loadError && items.length === 0 && !grouped && props.emptyMode !== null;

  return (
    <section className="entity-list" aria-label={`${label} list`}>
      <div className="entity-list__head">
        <h2 className="entity-list__title">{props.title}</h2>
        <EntitySearchBox
          noun={KIND_PLURAL[kind]}
          value={props.query}
          onChange={props.onQuery}
          matchCount={items.length}
          totalCount={props.totalCount}
        />
        <div className="entity-list__tools">
          {props.newAction}
          {props.filters && (
            <EntityFilters count={props.filters.count}>{props.filters.children}</EntityFilters>
          )}
        </div>
        <label className="entity-list__sort">
          <span className="ui-visually-hidden">{`Sort ${KIND_PLURAL[kind]} by`}</span>
          <Select
            value={props.sort.value}
            disabled={props.sort.options.length < 2}
            onChange={(event) => props.sort.onChange(event.currentTarget.value as EntitySortKey)}
          >
            {props.sort.options.map((key) => (
              <option key={key} value={key}>
                {`Sort: ${SORT_LABEL[key]}`}
              </option>
            ))}
          </Select>
        </label>
      </div>
      {props.banner}
      {props.bar}
      <div
        className="entity-list__scroll"
        aria-busy={loading || props.busy ? "true" : undefined}
        data-entity-scroll=""
      >
        {loading && (
          <div className="entity-list__status">
            <Spinner label="Refreshing entities…" />
          </div>
        )}
        {showSkeleton && (
          <div className="entity-list__skeleton" aria-hidden="true">
            <Skeleton size="full" />
            <Skeleton size="full" />
            <Skeleton size="full" />
          </div>
        )}
        {loadError && !loading && (
          <EmptyState
            title={`Could not load ${KIND_PLURAL[kind]}.`}
            action={<Button onClick={props.onRetry}>Retry</Button>}
          />
        )}
        {showEmpty && <EmptyContent {...props} />}
        {(items.length > 0 || grouped) && (
          <div role="listbox" aria-label={label} className="entity-list__options">
            {rows}
          </div>
        )}
      </div>
    </section>
  );
}
