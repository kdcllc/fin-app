import type { KeyboardEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  CreditCard,
  Landmark,
  Receipt,
  Scale,
  TrendingUp,
} from "lucide-react";
import { IconButton, Money } from "../../components";
import {
  isReconcilable,
  type AccountType,
  type AccountViewRow,
  type AccountViewSort,
  type AccountViewSortKey,
  type ReconcileSummary,
} from "../../core";
import { describeSubtype, isRoot, TYPE_LABELS } from "./account-utils";

const TYPE_ICONS: Record<AccountType, typeof Landmark> = {
  ASSET: Landmark,
  LIABILITY: CreditCard,
  INCOME: TrendingUp,
  EXPENSE: Receipt,
  EQUITY: Scale,
};

const COLUMN_HEADERS: Record<string, { label: string; end: boolean; sortKey: AccountViewSortKey }> =
  {
    type: { label: "Type", end: false, sortKey: "type" },
    subtype: { label: "Subtype", end: false, sortKey: "subtype" },
    last4: { label: "Last 4", end: false, sortKey: "last4" },
    own: { label: "Own balance", end: true, sortKey: "own" },
    total: { label: "Total", end: true, sortKey: "balance" },
    reconciled: { label: "Reconciled", end: true, sortKey: "reconciled" },
  };

/** Header click cycle: ascending, then descending, then off (back to the natural tree order). */
function nextHeaderSort(current: AccountViewSort, key: AccountViewSortKey): AccountViewSort {
  if (current.key !== key) return { key, direction: "asc" };
  if (current.direction === "asc") return { key, direction: "desc" };
  return { key: "tree", direction: "asc" };
}

function SortHeader({
  label,
  sortKey,
  sort,
  onSort,
}: {
  label: string;
  sortKey: AccountViewSortKey;
  sort: AccountViewSort;
  onSort: (next: AccountViewSort) => void;
}) {
  const direction = sort.key === sortKey ? sort.direction : null;
  return (
    <button
      type="button"
      className={`ui-table__sort${direction ? " ui-table__sort--active" : ""}`}
      onClick={() => onSort(nextHeaderSort(sort, sortKey))}
    >
      <span>{label}</span>
      <span className="ui-table__sort-icon" aria-hidden="true">
        {direction === "asc" ? (
          <ArrowUp size={14} />
        ) : direction === "desc" ? (
          <ArrowDown size={14} />
        ) : (
          <ChevronsUpDown size={14} />
        )}
      </span>
    </button>
  );
}

function ariaSortFor(sort: AccountViewSort, key: AccountViewSortKey) {
  if (sort.key !== key) return "none" as const;
  return sort.direction === "asc" ? ("ascending" as const) : ("descending" as const);
}

const COLUMN_ORDER = ["type", "subtype", "last4", "own", "total", "reconciled"];

export interface TaxTag {
  label: string;
  title: string;
  inherited: boolean;
}

export interface AccountTreeGridProps {
  rows: AccountViewRow[];
  treeMode: boolean;
  /** Ids of rows that have children in the current view. */
  parents: ReadonlySet<number>;
  collapsed: ReadonlySet<number>;
  selectedId: number | null;
  /** Optional columns to show, in any order. */
  visibleColumns: readonly string[];
  summaries: ReadonlyMap<number, ReconcileSummary>;
  taxTags: ReadonlyMap<number, TaxTag>;
  sort: AccountViewSort;
  onSortChange: (next: AccountViewSort) => void;
  onSelect: (id: number) => void;
  onToggle: (id: number) => void;
  onOpen: (id: number) => void;
}

interface RowProps {
  row: AccountViewRow;
  treeMode: boolean;
  isParent: boolean;
  expanded: boolean;
  selected: boolean;
  tabbable: boolean;
  columns: readonly string[];
  summary: ReconcileSummary | undefined;
  tax: TaxTag | undefined;
  onSelect: (id: number) => void;
  onToggle: (id: number) => void;
  onOpen: (id: number) => void;
}

function AccountRowView(props: RowProps) {
  const { row, treeMode, isParent, expanded, selected, tabbable, columns, summary, tax } = props;
  const { account } = row;
  const Icon = TYPE_ICONS[account.type];
  const reconcilable = isReconcilable(account.type) && !account.placeholder;
  const className = [
    "accounts-row",
    selected ? "accounts-row--selected" : "",
    account.placeholder || isRoot(account) ? "accounts-row--muted" : "",
    row.matched ? "" : "accounts-row--context",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <tr
      role="row"
      data-account-id={account.id}
      aria-level={treeMode ? row.depth + 1 : 1}
      aria-expanded={isParent ? expanded : undefined}
      aria-selected={selected}
      tabIndex={tabbable ? 0 : -1}
      className={className}
      onClick={() => props.onSelect(account.id)}
      onDoubleClick={() => props.onOpen(account.id)}
    >
      <td role="gridcell" className="accounts-name-cell">
        <span className="accounts-name">
          {isParent ? (
            <IconButton
              size="sm"
              tabIndex={-1}
              className="accounts-chevron"
              label={`${expanded ? "Collapse" : "Expand"} ${account.name}`}
              icon={expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              onClick={(event) => {
                event.stopPropagation();
                props.onToggle(account.id);
              }}
            />
          ) : (
            <span className="accounts-chevron-spacer" aria-hidden="true" />
          )}
          <span className="accounts-type-icon" aria-hidden="true">
            <Icon size={14} />
          </span>
          <button
            type="button"
            tabIndex={-1}
            className="accounts-name-button"
            onClick={() => {
              props.onSelect(account.id);
              props.onOpen(account.id);
            }}
          >
            {treeMode ? account.name : row.path}
          </button>
          {account.archived ? <span className="accounts-badge">Archived</span> : null}
          {tax !== undefined ? (
            <small
              data-testid={`tax-tag-${account.id}`}
              className={
                tax.inherited ? "accounts-tax-tag accounts-tax-tag--inherited" : "accounts-tax-tag"
              }
              title={tax.title}
            >
              {tax.label}
            </small>
          ) : null}
        </span>
      </td>
      {COLUMN_ORDER.filter((id) => columns.includes(id)).map((id) => {
        switch (id) {
          case "type":
            return (
              <td role="gridcell" key={id}>
                {TYPE_LABELS[account.type]}
              </td>
            );
          case "subtype":
            return (
              <td role="gridcell" key={id}>
                {describeSubtype(account.subtype)}
              </td>
            );
          case "last4":
            return (
              <td role="gridcell" key={id}>
                {account.last4 ?? ""}
              </td>
            );
          case "own":
            return (
              <td role="gridcell" key={id} className="accounts-amount">
                <Money cents={row.own_balance_cents} />
              </td>
            );
          case "total":
            return (
              <td role="gridcell" key={id} className="accounts-amount">
                <Money cents={row.rolled_up_balance_cents} />
              </td>
            );
          default:
            return (
              <td
                role="gridcell"
                key={id}
                className="accounts-amount"
                title={
                  reconcilable
                    ? summary?.lastStatementDate
                      ? `Last reconciled ${summary.lastStatementDate}`
                      : "Never reconciled"
                    : undefined
                }
              >
                {reconcilable ? <Money cents={summary?.reconciledCents ?? 0} /> : null}
              </td>
            );
        }
      })}
    </tr>
  );
}

export function AccountTreeGrid({
  rows,
  treeMode,
  parents,
  collapsed,
  selectedId,
  visibleColumns,
  summaries,
  taxTags,
  sort,
  onSortChange,
  onSelect,
  onToggle,
  onOpen,
}: AccountTreeGridProps) {
  const columns = COLUMN_ORDER.filter((id) => visibleColumns.includes(id));
  const tabbableId =
    selectedId !== null && rows.some((r) => r.account.id === selectedId)
      ? selectedId
      : (rows[0]?.account.id ?? null);

  function focusRow(grid: HTMLElement, id: number) {
    grid.querySelector<HTMLElement>(`tr[data-account-id="${id}"]`)?.focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTableElement>) {
    const target = event.target as HTMLElement;
    if (target.tagName !== "TR") return;
    const index = rows.findIndex((r) => r.account.id === Number(target.dataset.accountId));
    if (index < 0) return;
    const grid = event.currentTarget;
    const row = rows[index];
    const id = row.account.id;
    const move = (to: number) => {
      const next = rows[Math.max(0, Math.min(rows.length - 1, to))];
      onSelect(next.account.id);
      focusRow(grid, next.account.id);
    };
    switch (event.key) {
      case "ArrowDown":
        move(index + 1);
        break;
      case "ArrowUp":
        move(index - 1);
        break;
      case "Home":
        move(0);
        break;
      case "End":
        move(rows.length - 1);
        break;
      case "Enter":
        onOpen(id);
        break;
      case "ArrowRight":
        if (!treeMode || !parents.has(id)) return;
        if (collapsed.has(id)) onToggle(id);
        else move(index + 1);
        break;
      case "ArrowLeft": {
        if (!treeMode) return;
        if (parents.has(id) && !collapsed.has(id)) {
          onToggle(id);
          break;
        }
        let parent = index - 1;
        while (parent >= 0 && rows[parent].depth >= row.depth) parent -= 1;
        if (parent >= 0) move(parent);
        break;
      }
      default:
        return;
    }
    event.preventDefault();
  }

  return (
    <div className="accounts-grid-wrap">
      <table
        role="treegrid"
        aria-label="Accounts"
        aria-rowcount={rows.length + 1}
        className="accounts-grid"
        onKeyDown={onKeyDown}
      >
        <thead>
          <tr role="row">
            <th
              role="columnheader"
              scope="col"
              className="accounts-name-head"
              aria-sort={ariaSortFor(sort, "name")}
            >
              <SortHeader label="Account" sortKey="name" sort={sort} onSort={onSortChange} />
            </th>
            {columns.map((id) => (
              <th
                role="columnheader"
                scope="col"
                key={id}
                aria-sort={ariaSortFor(sort, COLUMN_HEADERS[id].sortKey)}
                className={COLUMN_HEADERS[id].end ? "accounts-amount" : undefined}
              >
                <SortHeader
                  label={COLUMN_HEADERS[id].label}
                  sortKey={COLUMN_HEADERS[id].sortKey}
                  sort={sort}
                  onSort={onSortChange}
                />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <AccountRowView
              key={row.account.id}
              row={row}
              treeMode={treeMode}
              isParent={treeMode && parents.has(row.account.id)}
              expanded={!collapsed.has(row.account.id)}
              selected={row.account.id === selectedId}
              tabbable={row.account.id === tabbableId}
              columns={columns}
              summary={summaries.get(row.account.id)}
              tax={taxTags.get(row.account.id)}
              onSelect={onSelect}
              onToggle={onToggle}
              onOpen={onOpen}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}
