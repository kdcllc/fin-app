import { useMemo } from "react";
import { Button, Checkbox, EmptyState } from "../../components";
import type { Account } from "../../core";
import { describeSubtype } from "../accounts/account-utils";
import { EntityNewButton } from "./EntityNewButton";
import { EntityWorkspace } from "./EntityWorkspace";
import { emptyModeFor, sortItems, type EntityTabCommon } from "./entity-list";
import { matchesSearch } from "./entity-search";
import {
  READ_ONLY_TITLE,
  tableLabel,
  type EntityDetailsInfo,
  type EntityListItem,
} from "./entity-types";

interface AccountsTabProps extends EntityTabCommon {
  accounts: Account[];
  showClosed: boolean;
  onShowClosed: (value: boolean) => void;
  onEdit: (id: number) => void;
  onClose: (id: number) => void;
  onReopen: (id: number) => void;
  onDelete: (id: number, name: string) => void;
}

export function AccountsTab(props: AccountsTabProps) {
  const { accounts, showClosed, readOnly } = props;

  const items = useMemo<EntityListItem[]>(
    () =>
      sortItems(
        accounts
          .filter(
            // The closed view lists only closed accounts.
            (a) =>
              (showClosed ? a.archived : !a.archived) &&
              matchesSearch(props.query, [a.name, a.last4]),
          )
          .map((a) => ({
            id: a.id,
            name: a.name,
            secondary: [
              a.subtype === null ? "Not set" : describeSubtype(a.subtype),
              a.last4 ? `Last 4: ${a.last4}` : null,
              a.archived ? "Closed" : null,
            ]
              .filter(Boolean)
              .join(" · "),
            archived: a.archived,
            count: null,
            totalCents: null,
          })),
        "name",
      ),
    [accounts, showClosed, props.query],
  );

  const closedCount = useMemo(() => accounts.filter((a) => a.archived).length, [accounts]);
  const selected = accounts.find((a) => a.id === props.selectedId) ?? null;
  const readOnlyTitle = readOnly ? READ_ONLY_TITLE : undefined;
  const details: EntityDetailsInfo | null = selected && {
    id: selected.id,
    name: selected.name,
    badge: selected.archived ? "Closed" : null,
    actions: {
      primary: {
        label: "Edit",
        ariaLabel: `Edit ${selected.name}`,
        onClick: () => props.onEdit(selected.id),
        disabled: readOnly,
        title: readOnlyTitle,
      },
      menu: [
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
  };

  return (
    <EntityWorkspace
      repos={props.repos}
      kind="account"
      period={props.period}
      slots={{ readOnly: props.readOnly, onChanged: props.onChanged }}
      details={details}
      list={{
        kind: "account",
        items,
        totalCount: accounts.length,
        query: props.query,
        onQuery: props.onQuery,
        selectedId: props.selectedId,
        onSelect: props.onSelect,
        newAction: <EntityNewButton kind="account" onNew={props.onNew} readOnly={readOnly} />,
        sort: { value: "name", options: ["name"], onChange: props.onSortKey },
        filters: {
          count: showClosed ? 1 : 0,
          children: (
            <Checkbox
              label={`Only closed accounts (${closedCount})`}
              checked={showClosed}
              onChange={(event) => props.onShowClosed(event.currentTarget.checked)}
            />
          ),
        },
        title: tableLabel("account"),
        busy: false,
        loading: props.loading,
        loadError: props.loadError,
        onRetry: props.onRetry,
        emptyMode:
          showClosed && closedCount === 0 && !props.loading && !props.loadError
            ? "no-entities"
            : !props.loading &&
                !props.loadError &&
                !showClosed &&
                accounts.length > 0 &&
                accounts.every((a) => a.archived)
              ? "all-hidden"
              : emptyModeFor({
                  loading: props.loading,
                  loadError: props.loadError,
                  activityBusy: false,
                  total: accounts.length,
                  query: props.query,
                  hasEntities: false,
                }),
        onShowHidden: () => props.onShowClosed(true),
        emptyContent:
          showClosed && closedCount === 0 ? (
            <EmptyState
              title="No closed accounts."
              action={<Button onClick={() => props.onShowClosed(false)}>Show all accounts</Button>}
            />
          ) : undefined,
        periodLabel: props.periodLabel,
        allTime: true,
        onShowAllTime: props.onShowAllTime,
        onNew: props.onNew,
        newDisabled: readOnly,
        newTitle: readOnlyTitle,
      }}
    />
  );
}
