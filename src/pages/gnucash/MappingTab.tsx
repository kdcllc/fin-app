import { useMemo } from "react";
import {
  mappingAccountTargets,
  mappingCategoryTargets,
  mappingStatus,
  suggestAccountMappings,
  suggestCategoryMappings,
  type GnucashAccount,
  type MappingSuggestion,
} from "../../core";
import {
  Button,
  Card,
  ConfirmDialog,
  DataTable,
  EmptyState,
  InlineAlert,
  Select,
  Spinner,
} from "../../components";
import type { DataTableColumn } from "../../components";
import { AccountTree } from "./AccountTree";
import { BlockingPanel } from "./BlockingPanel";
import { LINK_CHANGE_WARNING, LINK_CHANGE_WARNING_ORPHAN, buildAccountTree } from "./model";
import type { MappingState } from "./use-mapping";

type Kind = "account" | "category";
interface Linkable {
  id: number;
  name: string;
  gnucash_guid: string | null;
  /** A closed account or category keeps its link and is marked "(closed)". */
  archived?: boolean;
}

function closedLabel(entity: Linkable | undefined): string | undefined {
  if (entity === undefined) return undefined;
  return entity.archived === true ? `${entity.name} (closed)` : entity.name;
}

interface MappingTabProps {
  mapping: MappingState;
  gnucashAccounts: GnucashAccount[];
  blocked: boolean;
  blockingReason: string;
  onRelink: () => void;
}

interface LinkTableProps {
  kind: Kind;
  title: string;
  entityHeader: string;
  mappedHeader: string;
  entities: Linkable[];
  targets: GnucashAccount[];
  gnucashAccounts: GnucashAccount[];
  mapping: MappingState;
}

function LinkTable({
  kind,
  title,
  entityHeader,
  mappedHeader,
  entities,
  targets,
  gnucashAccounts,
  mapping,
}: LinkTableProps) {
  const { mappingBusy, requestLinkChange, clearLink, applyMapping } = mapping;

  function isOrphan(entity: Linkable): boolean {
    return (
      entity.gnucash_guid !== null && !targets.some((target) => target.guid === entity.gnucash_guid)
    );
  }

  function change(entity: Linkable, guid: string) {
    requestLinkChange(`${kind}-${entity.id}`, entity.gnucash_guid, isOrphan(entity), () => {
      if (guid.length === 0) void clearLink(kind, entity.id);
      else void applyMapping(kind, entity.id, guid);
    });
  }

  const columns: Array<DataTableColumn<Linkable>> = [
    {
      id: "name",
      header: entityHeader,
      cell: (entity) => (entity.archived === true ? `${entity.name} (closed)` : entity.name),
    },
    {
      id: "mapped",
      header: mappedHeader,
      cell: (entity) => {
        const current = entity.gnucash_guid;
        const linkedLabel = gnucashAccounts.find((account) => account.guid === current)?.full_path;
        return (
          <Select
            aria-label={`${mappedHeader} for ${entity.name}`}
            value={current ?? ""}
            disabled={mappingBusy}
            onChange={(event) => change(entity, event.currentTarget.value)}
          >
            <option value="">— unmapped —</option>
            {isOrphan(entity) && current !== null && (
              <option value={current}>{`${linkedLabel ?? current} (linked)`}</option>
            )}
            {targets.map((target) => (
              <option key={target.guid} value={target.guid}>
                {target.full_path}
              </option>
            ))}
          </Select>
        );
      },
    },
    {
      id: "actions",
      header: "Actions",
      width: "sm",
      cell: (entity) =>
        entity.gnucash_guid !== null ? (
          <Button
            size="sm"
            disabled={mappingBusy}
            aria-label={`Clear link for ${entity.name}`}
            onClick={() =>
              requestLinkChange(
                `${kind}-${entity.id}`,
                entity.gnucash_guid,
                isOrphan(entity),
                () => void clearLink(kind, entity.id),
              )
            }
          >
            Clear
          </Button>
        ) : null,
    },
  ];

  return (
    <Card title={title}>
      <DataTable
        aria-label={title}
        columns={columns}
        rows={entities}
        getRowId={(entity) => `${kind}-${entity.id}`}
        emptyState={<EmptyState title="Nothing to map yet" />}
      />
    </Card>
  );
}

interface SuggestionTableProps {
  kind: Kind;
  title: string;
  entityHeader: string;
  targetHeader: string;
  suggestions: MappingSuggestion[];
  nameOf: (id: number) => string | undefined;
  targets: GnucashAccount[];
  mapping: MappingState;
}

function SuggestionTable({
  kind,
  title,
  entityHeader,
  targetHeader,
  suggestions,
  nameOf,
  targets,
  mapping,
}: SuggestionTableProps) {
  const columns: Array<DataTableColumn<MappingSuggestion>> = [
    {
      id: "entity",
      header: entityHeader,
      cell: (suggestion) => nameOf(suggestion.finEntityId) ?? suggestion.finEntityId,
    },
    {
      id: "gnucash",
      header: targetHeader,
      cell: (suggestion) =>
        targets.find((target) => target.guid === suggestion.gnucashGuid)?.full_path ??
        suggestion.gnucashGuid,
    },
    { id: "reason", header: "Reason", cell: (suggestion) => suggestion.reason },
    {
      id: "action",
      header: "Action",
      width: "sm",
      cell: (suggestion) => (
        <Button
          size="sm"
          disabled={mapping.mappingBusy}
          aria-label={`Apply mapping for ${nameOf(suggestion.finEntityId) ?? suggestion.finEntityId}`}
          onClick={() =>
            void mapping.applyMapping(kind, suggestion.finEntityId, suggestion.gnucashGuid)
          }
        >
          Apply
        </Button>
      ),
    },
  ];
  return (
    <Card title={title}>
      <DataTable
        aria-label={title}
        columns={columns}
        rows={suggestions}
        getRowId={(suggestion) => `${kind}-suggestion-${suggestion.finEntityId}`}
      />
    </Card>
  );
}

export function MappingTab({
  mapping,
  gnucashAccounts,
  blocked,
  blockingReason,
  onRelink,
}: MappingTabProps) {
  const { finAccounts, finCategories, pendingLinkChange, setPendingLinkChange } = mapping;

  const accountSuggestions = useMemo(
    () => suggestAccountMappings(finAccounts, gnucashAccounts),
    [finAccounts, gnucashAccounts],
  );
  const categorySuggestions = useMemo(
    () => suggestCategoryMappings(finCategories, gnucashAccounts),
    [finCategories, gnucashAccounts],
  );
  const warnings = useMemo(
    () => mappingStatus(finAccounts, finCategories, gnucashAccounts),
    [finAccounts, finCategories, gnucashAccounts],
  );
  const accountTargets = useMemo(
    () =>
      mappingAccountTargets(gnucashAccounts).sort((a, b) => a.full_path.localeCompare(b.full_path)),
    [gnucashAccounts],
  );
  const categoryTargets = useMemo(
    () =>
      mappingCategoryTargets(gnucashAccounts).sort((a, b) =>
        a.full_path.localeCompare(b.full_path),
      ),
    [gnucashAccounts],
  );
  const tree = useMemo(() => buildAccountTree(gnucashAccounts), [gnucashAccounts]);

  if (blocked) return <BlockingPanel reason={blockingReason} onRelink={onRelink} />;
  if (mapping.mappingLoading) return <Spinner label="Loading mappings…" />;
  if (mapping.mappingError !== null) {
    return <InlineAlert tone="error">{mapping.mappingError}</InlineAlert>;
  }

  const hasWarnings =
    warnings.unmappedFinAccounts.length > 0 ||
    warnings.unmappedCategories.length > 0 ||
    warnings.unmappedGnucashAccounts.length > 0;

  return (
    <div className="gnucash-stack">
      {mapping.mappingActionError !== null && (
        <InlineAlert tone="error">{mapping.mappingActionError}</InlineAlert>
      )}
      {hasWarnings && (
        <Card title="Unmapped warnings">
          <div className="gnucash-stack">
            {warnings.unmappedFinAccounts.length > 0 && (
              <p>
                {`Unmapped fin-app accounts: ${warnings.unmappedFinAccounts.map((a) => a.name).join(", ")}`}
              </p>
            )}
            {warnings.unmappedCategories.length > 0 && (
              <p>
                {`Unmapped categories: ${warnings.unmappedCategories.map((c) => c.name).join(", ")}`}
              </p>
            )}
            {warnings.unmappedGnucashAccounts.length > 0 && (
              <p>
                {`Unmapped GnuCash accounts: ${warnings.unmappedGnucashAccounts.map((a) => a.full_path).join(", ")}`}
              </p>
            )}
          </div>
        </Card>
      )}

      {accountSuggestions.length > 0 && (
        <SuggestionTable
          kind="account"
          title="Account suggestions"
          entityHeader="Fin account"
          targetHeader="GnuCash account"
          suggestions={accountSuggestions}
          nameOf={(id) => closedLabel(finAccounts.find((account) => account.id === id))}
          targets={accountTargets}
          mapping={mapping}
        />
      )}
      <LinkTable
        kind="account"
        title="Fin-app accounts"
        entityHeader="Account"
        mappedHeader="Mapped GnuCash account"
        entities={finAccounts}
        targets={accountTargets}
        gnucashAccounts={gnucashAccounts}
        mapping={mapping}
      />
      {categorySuggestions.length > 0 && (
        <SuggestionTable
          kind="category"
          title="Category suggestions"
          entityHeader="Category"
          targetHeader="GnuCash expense"
          suggestions={categorySuggestions}
          nameOf={(id) => closedLabel(finCategories.find((category) => category.id === id))}
          targets={categoryTargets}
          mapping={mapping}
        />
      )}
      <LinkTable
        kind="category"
        title="Categories"
        entityHeader="Category"
        mappedHeader="Mapped GnuCash expense"
        entities={finCategories}
        targets={categoryTargets}
        gnucashAccounts={gnucashAccounts}
        mapping={mapping}
      />
      <Card title="GnuCash account tree">
        {tree.length === 0 ? (
          <EmptyState title="No GnuCash accounts loaded" />
        ) : (
          <AccountTree nodes={tree} ariaLabel="GnuCash accounts" />
        )}
      </Card>

      <ConfirmDialog
        open={pendingLinkChange !== null}
        title="Confirm link change"
        message={pendingLinkChange?.orphan ? LINK_CHANGE_WARNING_ORPHAN : LINK_CHANGE_WARNING}
        confirmLabel="Continue"
        tone="danger"
        onConfirm={() => {
          const pending = pendingLinkChange;
          setPendingLinkChange(null);
          pending?.run();
        }}
        onCancel={() => setPendingLinkChange(null)}
      />
    </div>
  );
}
