/**
 * Accounts page: a keyboard-navigable tree table of the double-entry account tree with
 * natural-sign balances as of a date, plus add/edit/close/reopen, opening balances, reconcile
 * summaries, saved views and register navigation. Data access goes through `repos` and the
 * core public entry only.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Archive,
  ArchiveRestore,
  BookOpen,
  CheckCheck,
  FileText,
  Info,
  Pencil,
  Plus,
  Scale,
} from "lucide-react";
import {
  ColumnChooser,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Button,
  InlineAlert,
  Field,
  Money,
  PageHeader,
  Spinner,
  StatusBar,
  TextInput,
  Toolbar,
  ToolbarButton,
  type StatusBarItem,
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../components";
import {
  ValidationError,
  DEFAULT_ACCOUNT_VIEW_SORT,
  accountViewRefKey,
  EMPTY_ACCOUNT_VIEW_CRITERIA,
  formatLocalIsoDate,
  getAccountTree,
  getReconcileSummaries,
  isReconcilable,
  resolveAccountView,
  resolveEffectiveTaxLines,
  reopenAccount,
  setOpeningBalance,
  validateAccountViewCriteria,
  type AccountViewCriteria,
  type AccountViewRef,
  type AccountViewSort,
  type SavedAccountView,
  type AccountTaxLineMapping,
  type AccountTreeNode,
  type LedgerAccount,
  type ReconcileSummary,
  type Repositories,
  type TaxLine,
} from "../core";
import { formatCents, parseCurrencyToCents } from "../ui-format";
import { useBookReadOnly } from "../book-access";
import { useAccountChangeSync } from "../account-changes";
import { AccountStatementsPanel } from "./statement-library/AccountStatementsPanel";
import { AccountDetailsDialog, type AccountDetailsTarget } from "./accounts/AccountDetailsDialog";
import { AccountTreeGrid, type TaxTag } from "./accounts/AccountTreeGrid";
import { CloseAccountDialog } from "./accounts/CloseAccountDialog";
import { OpeningBalanceDialog } from "./accounts/OpeningBalanceDialog";
import { TaxLinesDialog, type TaxLineRow } from "./accounts/TaxLinesDialog";
import { ViewsBar } from "./accounts/ViewsBar";
import {
  cloneCriteria,
  definitionOf,
  flattenVisible,
  isProtected,
  isRoot,
  PRESET_ALL_REF,
  taxLineShortLabel,
  toUiErrorMessage,
  TOTAL_LABELS,
  withUniquePaths,
} from "./accounts/account-utils";
import { TOGGLEABLE_COLUMNS, useAccountColumns } from "./accounts/use-account-columns";

export interface AccountsPageProps {
  repos: Repositories;
  /** Called with the account id when the user opens an account's register. */
  onOpenRegister: (accountId: number) => void;
  /** Opens the Reconcile page for an account; the Reconcile button renders only when given. */
  onReconcile?: (accountId: number) => void;
  /** Starts a statement import for an account (from its Statements panel); hidden when absent. */
  onImportStatement?: (accountId: number) => void;
}

const NAME_ONLY_COLUMNS = TOGGLEABLE_COLUMNS.map((c) => ({ id: c.id as string, label: c.label }));

export function AccountsPage({
  repos,
  onOpenRegister,
  onReconcile,
  onImportStatement,
}: AccountsPageProps) {
  const [asOf, setAsOf] = useState(() => formatLocalIsoDate(new Date()));
  const [criteria, setCriteria] = useState<AccountViewCriteria>(() =>
    cloneCriteria(EMPTY_ACCOUNT_VIEW_CRITERIA),
  );
  const [sort, setSort] = useState<AccountViewSort>(DEFAULT_ACCOUNT_VIEW_SORT);
  // Last sort chosen in each view (keyed by accountViewRefKey), restored when switching back.
  const [viewSorts, setViewSorts] = useState<Readonly<Record<string, AccountViewSort>>>({});
  const [viewRef, setViewRef] = useState<AccountViewRef>(PRESET_ALL_REF);
  const [savedViews, setSavedViews] = useState<SavedAccountView[]>([]);
  const [viewsReady, setViewsReady] = useState(false);
  const [viewsError, setViewsError] = useState<string | null>(null);
  const [viewForm, setViewForm] = useState<"create" | "rename" | null>(null);
  const [viewName, setViewName] = useState("");
  const [viewFormError, setViewFormError] = useState<string | null>(null);
  const [confirmingDeleteView, setConfirmingDeleteView] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [tree, setTree] = useState<AccountTreeNode[]>([]);
  const [accounts, setAccounts] = useState<LedgerAccount[]>([]);
  const [summaries, setSummaries] = useState<Map<number, ReconcileSummary>>(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [taxLines, setTaxLines] = useState<TaxLine[]>([]);
  const [taxMappings, setTaxMappings] = useState<AccountTaxLineMapping[]>([]);
  const [taxError, setTaxError] = useState<string | null>(null);
  const [taxSaveError, setTaxSaveError] = useState<string | null>(null);
  const [taxDialogOpen, setTaxDialogOpen] = useState(false);

  const readOnly = useBookReadOnly();
  /** Keeps a visible error through the reload another page caused. */
  const keepErrorOnReload = useRef(false);
  /** Text of the last "could not load" error, which a successful load clears. */
  const loadError = useRef<string | null>(null);
  const notifyAccountChange = useAccountChangeSync(() => {
    keepErrorOnReload.current = true;
    setRefresh((n) => n + 1);
  });
  const [dialogTarget, setDialogTarget] = useState<AccountDetailsTarget | null>(null);
  const [statementsFor, setStatementsFor] = useState<{ id: number; name: string } | null>(null);
  const [closeConfirmId, setCloseConfirmId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const [openingOpen, setOpeningOpen] = useState(false);
  const [openingError, setOpeningError] = useState<string | null>(null);
  const [openingAccountId, setOpeningAccountId] = useState("");
  const [openingDate, setOpeningDate] = useState(() => formatLocalIsoDate(new Date()));
  const [openingAmount, setOpeningAmount] = useState("");

  const [collapsed, setCollapsed] = useState<Set<number>>(new Set());
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [visibleColumns, setVisibleColumns] = useAccountColumns();

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [nextTree, nextAccounts, nextSummaries] = await Promise.all([
          getAccountTree(repos.ledger, { asOf, includeArchived: true }),
          repos.ledger.listAccounts(),
          getReconcileSummaries(repos.ledger),
        ]);
        if (cancelled) return;
        setTree(nextTree);
        setAccounts(nextAccounts);
        setSummaries(nextSummaries);
        const keep = keepErrorOnReload.current;
        const failedLoad = loadError.current;
        keepErrorOnReload.current = false;
        loadError.current = null;
        setError((shown) => (keep && shown !== failedLoad ? shown : null));
      } catch (e) {
        if (!cancelled) {
          loadError.current = toUiErrorMessage(e);
          setError(loadError.current);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, asOf, refresh]);

  // Tax lines are a side concern: a failure shows a notice and leaves the page working.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [lines, mappings] = await Promise.all([
          repos.taxLines.list(),
          repos.taxLines.listMappings(),
        ]);
        if (cancelled) return;
        setTaxLines(lines);
        setTaxMappings(mappings);
        setTaxError(null);
      } catch (e) {
        if (cancelled) return;
        setTaxLines([]);
        setTaxMappings([]);
        setTaxError(toUiErrorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, refresh]);

  // Restore the last-used view and sort once on mount.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [list, state] = await Promise.all([
          repos.accountViews.list(),
          repos.accountViews.getState(),
        ]);
        if (cancelled) return;
        const def = definitionOf(state.ref, list);
        setSavedViews(list);
        setViewSorts(state.viewSorts ?? {});
        if (def !== null) {
          setViewRef(state.ref);
          setCriteria(cloneCriteria(def.criteria));
          setSort(state.sort);
        }
      } catch (e) {
        if (!cancelled) setViewsError(toUiErrorMessage(e));
      } finally {
        if (!cancelled) setViewsReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos]);

  const accountsById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const taxLinesById = useMemo(() => new Map(taxLines.map((l) => [l.id, l])), [taxLines]);
  const ownTaxLineByAccount = useMemo(
    () => new Map(taxMappings.map((m) => [m.accountId, m.taxLineId])),
    [taxMappings],
  );
  // Full account list (not a filtered view) so inheritance sees every ancestor.
  const effectiveTaxLines = useMemo(
    () =>
      resolveEffectiveTaxLines(
        accounts.map((a) => ({ id: a.id, parentId: a.parent_id })),
        taxMappings,
      ),
    [accounts, taxMappings],
  );
  // Tag shown beside each account with an own or inherited tax line, plus the dialog rows.
  const { taxTags, taxRows } = useMemo(() => {
    const tags = new Map<number, TaxTag>();
    const dialogRows: TaxLineRow[] = [];
    for (const account of accounts) {
      const lineId = effectiveTaxLines.get(account.id) ?? null;
      const taxLine = lineId === null ? undefined : taxLinesById.get(lineId);
      if (taxLine === undefined) continue;
      let source: string | null = null;
      if (!ownTaxLineByAccount.has(account.id)) {
        const seen = new Set<number>([account.id]);
        let current = account.parent_id === null ? undefined : accountsById.get(account.parent_id);
        while (current !== undefined && !seen.has(current.id)) {
          if (ownTaxLineByAccount.has(current.id)) {
            source = current.name;
            break;
          }
          seen.add(current.id);
          current = current.parent_id === null ? undefined : accountsById.get(current.parent_id);
        }
      }
      tags.set(account.id, {
        label: taxLineShortLabel(taxLine),
        title: source === null ? taxLine.label : `Inherited from ${source}`,
        inherited: source !== null,
      });
      dialogRows.push({ account, taxLine, inheritedFrom: source });
    }
    return { taxTags: tags, taxRows: dialogRows };
  }, [accounts, accountsById, effectiveTaxLines, ownTaxLineByAccount, taxLinesById]);

  const reconciledCents = useMemo(
    () => new Map(Array.from(summaries, ([id, summary]) => [id, summary.reconciledCents])),
    [summaries],
  );
  const resolved = useMemo(
    () => resolveAccountView(tree, criteria, sort, { reconciledCents }),
    [tree, criteria, sort, reconciledCents],
  );
  const rows = resolved.rows;
  // Every sort keeps the hierarchy (siblings are reordered), so the tree always applies.
  const { visible, parents } = useMemo(() => flattenVisible(rows, collapsed), [rows, collapsed]);
  const allPickRows = useMemo(
    () =>
      withUniquePaths(
        resolveAccountView(
          tree,
          { ...cloneCriteria(EMPTY_ACCOUNT_VIEW_CRITERIA), includeArchived: true },
          DEFAULT_ACCOUNT_VIEW_SORT,
        ).rows.filter((row) => row.account.parent_id !== null),
      ),
    [tree],
  );
  // Picker options use the tree's own predicate (matchAccountView via resolveAccountView) with
  // the picked ids ignored, so they respect every other active filter.
  const pickLabels = useMemo(
    () => Object.fromEntries(allPickRows.map((row) => [String(row.account.id), row.path])),
    [allPickRows],
  );
  const pickRows = useMemo(
    () =>
      // The default sort never reads reconciled balances, so they are not a dependency here.
      resolveAccountView(tree, { ...criteria, accountIds: [] }, DEFAULT_ACCOUNT_VIEW_SORT)
        .rows.filter((row) => row.matched && row.account.parent_id !== null)
        .map((row) => ({ ...row, path: pickLabels[String(row.account.id)] ?? row.path })),
    [tree, criteria, pickLabels],
  );

  const effectiveRef = definitionOf(viewRef, savedViews) === null ? PRESET_ALL_REF : viewRef;
  const selectedSaved =
    effectiveRef.kind === "saved"
      ? (savedViews.find((v) => v.id === effectiveRef.id) ?? null)
      : null;
  const modified = useMemo(() => {
    const def = definitionOf(effectiveRef, savedViews);
    if (def === null) return false;
    try {
      return (
        JSON.stringify(validateAccountViewCriteria(criteria)) !==
          JSON.stringify(validateAccountViewCriteria(def.criteria)) ||
        sort.key !== def.sort.key ||
        sort.direction !== def.sort.direction
      );
    } catch {
      return true;
    }
  }, [criteria, sort, effectiveRef, savedViews]);

  // The selection only counts while its row is visible (a collapsed ancestor hides it).
  const selected = visible.find((r) => r.account.id === selectedId)?.account ?? null;
  const selectedReconcilable =
    selected !== null && isReconcilable(selected.type) && !selected.placeholder;

  function patchCriteria(patch: Partial<AccountViewCriteria>) {
    setCriteria((prev) => ({ ...prev, ...patch }));
  }

  function toggleCollapsed(id: number) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function persistViewState(
    ref: AccountViewRef,
    nextSort: AccountViewSort,
    nextViewSorts: Readonly<Record<string, AccountViewSort>> = viewSorts,
  ) {
    try {
      await repos.accountViews.setState({ ref, sort: nextSort, viewSorts: nextViewSorts });
    } catch {
      // Best-effort: remembering the last view/sort is a convenience (fails in read-only books).
    }
  }

  function selectView(ref: AccountViewRef, list: SavedAccountView[] = savedViews) {
    const def = definitionOf(ref, list) ?? definitionOf(PRESET_ALL_REF, list);
    if (def === null) return;
    const nextSort = viewSorts[accountViewRefKey(ref)] ?? def.sort;
    setViewRef(ref);
    setCriteria(cloneCriteria(def.criteria));
    setSort(nextSort);
    setViewForm(null);
    setConfirmingDeleteView(false);
    void persistViewState(ref, nextSort);
  }

  function changeSort(next: AccountViewSort) {
    const nextViewSorts = { ...viewSorts, [accountViewRefKey(effectiveRef)]: next };
    setSort(next);
    setViewSorts(nextViewSorts);
    void persistViewState(effectiveRef, next, nextViewSorts);
  }

  async function reloadViews(): Promise<SavedAccountView[] | null> {
    try {
      const list = await repos.accountViews.list();
      setSavedViews(list);
      return list;
    } catch (e) {
      setError(toUiErrorMessage(e));
      return null;
    }
  }

  function openViewForm(kind: "create" | "rename") {
    setError(null);
    setViewFormError(null);
    setConfirmingDeleteView(false);
    setViewName(kind === "rename" && selectedSaved !== null ? selectedSaved.name : "");
    setViewForm(kind);
  }

  async function handleSubmitViewForm(event: FormEvent) {
    event.preventDefault();
    if (viewForm === null || busy) return;
    setViewFormError(null);
    setBusy(true);
    try {
      if (viewForm === "create") {
        const created = await repos.accountViews.create({
          name: viewName,
          criteria: validateAccountViewCriteria(criteria),
          sort,
        });
        const list = await reloadViews();
        setViewForm(null);
        if (list !== null) selectView({ kind: "saved", id: created.id }, list);
      } else if (selectedSaved !== null) {
        const updated = await repos.accountViews.update(selectedSaved.id, {
          name: viewName,
          criteria: selectedSaved.criteria,
          sort: selectedSaved.sort,
        });
        if (updated === null) throw new Error("That saved view no longer exists.");
        await reloadViews();
        setViewForm(null);
      }
    } catch (e) {
      if (e instanceof ValidationError) setViewFormError(e.message);
      else {
        setViewForm(null);
        setError(toUiErrorMessage(e));
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveView() {
    if (selectedSaved === null) return;
    setError(null);
    try {
      const updated = await repos.accountViews.update(selectedSaved.id, {
        name: selectedSaved.name,
        criteria: validateAccountViewCriteria(criteria),
        sort,
      });
      if (updated === null) throw new Error("That saved view no longer exists.");
      await reloadViews();
    } catch (e) {
      setError(toUiErrorMessage(e));
    }
  }

  async function handleDeleteView() {
    if (selectedSaved === null) return;
    setError(null);
    try {
      await repos.accountViews.delete(selectedSaved.id);
      setConfirmingDeleteView(false);
      const list = await reloadViews();
      selectView(PRESET_ALL_REF, list ?? []);
    } catch (e) {
      setConfirmingDeleteView(false);
      setError(toUiErrorMessage(e));
    }
  }

  const openingChoices = useMemo(
    () =>
      accounts.filter(
        (account) =>
          !account.archived &&
          !account.placeholder &&
          account.system_role === null &&
          account.type !== "EQUITY",
      ),
    [accounts],
  );

  function openDialog(target: AccountDetailsTarget) {
    setError(null);
    setTaxSaveError(null);
    setStatus(null);
    setDialogTarget(target);
  }

  function openAddForm() {
    const parentOk =
      selected !== null && !selected.archived && (!selected.placeholder || isRoot(selected));
    openDialog({ mode: "add", parentId: parentOk ? selected.id : null });
  }

  function handleAccountSaved(result: {
    account: LedgerAccount;
    created: boolean;
    warning: string | null;
  }) {
    if (result.created) setSelectedId(result.account.id);
    setStatus(`${result.created ? "Added" : "Updated"} account "${result.account.name}".`);
    setTaxSaveError(result.warning);
    setDialogTarget(null);
    setRefresh((n) => n + 1);
    notifyAccountChange();
  }

  function handleClosed(account: LedgerAccount) {
    setCloseConfirmId(null);
    setError(null);
    setStatus(`Closed account "${account.name}".`);
    setRefresh((n) => n + 1);
    notifyAccountChange();
  }

  async function handleReopen(account: LedgerAccount) {
    setError(null);
    setStatus(null);
    try {
      await reopenAccount(repos, account.id);
      setStatus(`Reopened account "${account.name}".`);
      setRefresh((n) => n + 1);
      notifyAccountChange();
    } catch (e) {
      setError(toUiErrorMessage(e));
    }
  }

  function openOpeningDialog() {
    setError(null);
    setStatus(null);
    setOpeningError(null);
    setOpeningAmount("");
    setOpeningAccountId(
      selected !== null && openingChoices.some((a) => a.id === selected.id)
        ? String(selected.id)
        : "",
    );
    setOpeningOpen(true);
  }

  async function handleSetOpeningBalance(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setOpeningError(null);
    setStatus(null);

    if (openingAccountId === "") {
      setOpeningError("Choose an account for the opening balance.");
      return;
    }
    const cents = parseCurrencyToCents(openingAmount);
    if (cents === null) {
      setOpeningError("Enter the opening balance as a dollar amount such as 1234.56.");
      return;
    }
    setBusy(true);
    try {
      await setOpeningBalance(repos.ledger, Number(openingAccountId), openingDate, cents);
      notifyAccountChange();
      setStatus(
        cents === 0 ? "Opening balance cleared." : `Opening balance set to ${formatCents(cents)}.`,
      );
      setOpeningAmount("");
      setOpeningOpen(false);
      setRefresh((n) => n + 1);
    } catch (e) {
      setOpeningError(toUiErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const closeTarget = closeConfirmId === null ? null : (accountsById.get(closeConfirmId) ?? null);
  const loadingRows = (loading && tree.length === 0) || !viewsReady;
  const pageError = error ?? viewsError;

  const totalItems: StatusBarItem[] = [
    ...resolved.totals.byType.map((t) => ({
      id: t.type,
      label: TOTAL_LABELS[t.type],
      value: <Money cents={t.total_cents} />,
    })),
    ...(resolved.totals.net_cents !== null
      ? [{ id: "net", label: "Net", value: <Money cents={resolved.totals.net_cents} /> }]
      : []),
  ];

  const protectedSelected = selected !== null && isProtected(selected);
  const needsSelection = "Select an account first.";
  const readOnlyTitle = "This book is read-only.";

  return (
    <section className="page accounts-page">
      <PageHeader
        title="Accounts"
        subtitle="Your account tree and balances. To add one, press New: a checking account goes under Assets, a credit card under Liabilities."
        actions={
          <ColumnChooser
            columns={NAME_ONLY_COLUMNS}
            visible={visibleColumns}
            onChange={setVisibleColumns}
          />
        }
      />

      {pageError !== null ? (
        <InlineAlert
          tone="error"
          onDismiss={() => {
            setError(null);
            setViewsError(null);
          }}
        >
          {pageError}
        </InlineAlert>
      ) : null}
      <Toast
        message={status}
        durationMs={/\d/.test(status ?? "") ? TOAST_LONG_DURATION_MS : undefined}
        onDismiss={() => setStatus(null)}
      />
      {taxSaveError !== null ? (
        <InlineAlert tone="error" onDismiss={() => setTaxSaveError(null)}>
          {taxSaveError}
        </InlineAlert>
      ) : null}
      {taxError !== null ? (
        <InlineAlert tone="error">Tax lines are unavailable: {taxError}</InlineAlert>
      ) : null}

      <Toolbar aria-label="Account actions">
        <ToolbarButton
          label="Open"
          icon={<BookOpen size={16} />}
          disabled={selected === null}
          title={selected === null ? needsSelection : `Open the register for ${selected.name}`}
          onClick={() => selected !== null && onOpenRegister(selected.id)}
        />
        <ToolbarButton
          label="Details"
          icon={<Info size={16} />}
          disabled={selected === null || protectedSelected}
          title={
            selected === null
              ? needsSelection
              : protectedSelected
                ? "Root and system accounts have no details."
                : `Show details for ${selected.name}`
          }
          onClick={() => selected !== null && openDialog({ mode: "view", accountId: selected.id })}
        />
        <ToolbarButton
          label="Edit"
          icon={<Pencil size={16} />}
          disabled={readOnly || selected === null || protectedSelected}
          title={
            readOnly
              ? readOnlyTitle
              : selected === null
                ? needsSelection
                : protectedSelected
                  ? "Root and system accounts cannot be edited."
                  : `Edit ${selected.name}`
          }
          onClick={() => selected !== null && openDialog({ mode: "edit", accountId: selected.id })}
        />
        <ToolbarButton
          label="New"
          icon={<Plus size={16} />}
          variant="primary"
          disabled={readOnly}
          title={
            readOnly
              ? readOnlyTitle
              : "Add an account (the selected account is preselected as the parent)"
          }
          onClick={openAddForm}
        />
        {selected?.archived === true ? (
          <ToolbarButton
            label="Reopen account"
            icon={<ArchiveRestore size={16} />}
            disabled={readOnly}
            title={readOnly ? readOnlyTitle : `Reopen ${selected.name}`}
            onClick={() => void handleReopen(selected)}
          />
        ) : (
          <ToolbarButton
            label="Close account"
            icon={<Archive size={16} />}
            disabled={readOnly || selected === null || protectedSelected}
            title={
              readOnly
                ? readOnlyTitle
                : selected === null
                  ? needsSelection
                  : protectedSelected
                    ? "Root and system accounts cannot be closed."
                    : `Close ${selected.name}`
            }
            onClick={() => selected !== null && setCloseConfirmId(selected.id)}
          />
        )}
        {onReconcile !== undefined ? (
          <ToolbarButton
            label="Reconcile"
            icon={<CheckCheck size={16} />}
            disabled={readOnly || !selectedReconcilable}
            title={
              readOnly
                ? readOnlyTitle
                : selected === null
                  ? needsSelection
                  : selectedReconcilable
                    ? `Reconcile ${selected.name}`
                    : "Only asset and liability accounts that are not placeholders can be reconciled."
            }
            onClick={() => selected !== null && onReconcile(selected.id)}
          />
        ) : null}
        <ToolbarButton
          label="Statements"
          icon={<FileText size={16} />}
          disabled={selected === null || protectedSelected}
          title={
            selected === null
              ? needsSelection
              : protectedSelected
                ? "Root and system accounts have no statements."
                : `Statements stored for ${selected.name}`
          }
          onClick={() =>
            selected !== null && setStatementsFor({ id: selected.id, name: selected.name })
          }
        />
        <ToolbarButton
          label="Opening balance"
          icon={<Scale size={16} />}
          disabled={readOnly}
          title={readOnly ? readOnlyTitle : "Set an opening balance"}
          onClick={openOpeningDialog}
        />
        <ToolbarButton
          label="Tax lines"
          icon={<FileText size={16} />}
          title="Show which accounts carry a tax line"
          onClick={() => setTaxDialogOpen(true)}
        />
      </Toolbar>

      <ViewsBar
        asOf={asOf}
        onAsOf={(value) => setAsOf(value === "" ? formatLocalIsoDate(new Date()) : value)}
        viewRef={effectiveRef}
        savedViews={savedViews}
        hasSelectedSaved={selectedSaved !== null}
        modified={modified}
        onSelectView={selectView}
        onSaveView={() => void handleSaveView()}
        onOpenViewForm={openViewForm}
        onDeleteView={() => {
          setViewForm(null);
          setConfirmingDeleteView(true);
        }}
        criteria={criteria}
        onPatch={patchCriteria}
        onClear={() => setCriteria(cloneCriteria(EMPTY_ACCOUNT_VIEW_CRITERIA))}
        pickRows={pickRows}
        pickLabels={pickLabels}
        sort={sort}
        onSort={changeSort}
      />

      {loadingRows ? (
        <Spinner label="Loading accounts…" />
      ) : rows.length === 0 || resolved.matchedIds.length === 0 ? (
        <EmptyState
          title="No accounts match this view."
          description="Adjust the filters or clear them to see every account."
          action={
            <Button onClick={() => setCriteria(cloneCriteria(EMPTY_ACCOUNT_VIEW_CRITERIA))}>
              Clear filters
            </Button>
          }
        />
      ) : (
        <AccountTreeGrid
          rows={visible}
          parents={parents}
          collapsed={collapsed}
          selectedId={selected?.id ?? null}
          visibleColumns={visibleColumns}
          summaries={summaries}
          taxTags={taxTags}
          sort={sort}
          onSortChange={changeSort}
          onSelect={setSelectedId}
          onToggle={toggleCollapsed}
          onOpen={onOpenRegister}
        />
      )}

      {viewsReady && totalItems.length > 0 ? (
        <div role="group" aria-label="View totals">
          <StatusBar items={totalItems} />
        </div>
      ) : null}

      {statementsFor !== null ? (
        <AccountStatementsPanel
          repos={repos}
          account={statementsFor}
          onClose={() => setStatementsFor(null)}
          onImportStatement={onImportStatement}
        />
      ) : null}

      {dialogTarget !== null ? (
        <AccountDetailsDialog
          repos={repos}
          target={dialogTarget}
          onClose={() => setDialogTarget(null)}
          onSaved={handleAccountSaved}
          onClosedChange={(account, closed) => {
            setError(null);
            setStatus(`${closed ? "Closed" : "Reopened"} account "${account.name}".`);
            setRefresh((n) => n + 1);
            notifyAccountChange();
          }}
        />
      ) : null}

      {openingOpen ? (
        <OpeningBalanceDialog
          choices={openingChoices}
          accountsById={accountsById}
          accountId={openingAccountId}
          date={openingDate}
          amount={openingAmount}
          error={openingError}
          busy={busy}
          onAccountId={setOpeningAccountId}
          onDate={setOpeningDate}
          onAmount={setOpeningAmount}
          onSubmit={(e) => void handleSetOpeningBalance(e)}
          onCancel={() => setOpeningOpen(false)}
        />
      ) : null}

      {taxDialogOpen ? (
        <TaxLinesDialog
          repos={repos}
          rows={taxRows}
          accountsById={accountsById}
          unavailable={taxError}
          onClose={() => setTaxDialogOpen(false)}
        />
      ) : null}

      {closeTarget !== null ? (
        <CloseAccountDialog
          repos={repos}
          account={closeTarget}
          onClosed={handleClosed}
          onError={(message) => {
            setCloseConfirmId(null);
            setError(message);
          }}
          onCancel={() => setCloseConfirmId(null)}
        />
      ) : null}

      <ConfirmDialog
        open={confirmingDeleteView && selectedSaved !== null}
        title="Delete view"
        message={`Delete view ${selectedSaved?.name ?? ""}?`}
        confirmLabel="Delete"
        cancelLabel="Keep"
        tone="danger"
        onConfirm={() => void handleDeleteView()}
        onCancel={() => setConfirmingDeleteView(false)}
      />

      <Dialog
        open={viewForm !== null}
        title={viewForm === "rename" ? "Rename view" : "Save view"}
        onClose={() => setViewForm(null)}
      >
        <form
          onSubmit={(e) => void handleSubmitViewForm(e)}
          aria-label={viewForm === "create" ? "Save view form" : "Rename view form"}
          className="accounts-dialog-form"
        >
          {viewFormError !== null ? <InlineAlert tone="error">{viewFormError}</InlineAlert> : null}
          <Field label="View name">
            <TextInput
              maxLength={80}
              value={viewName}
              onChange={(e) => setViewName(e.target.value)}
            />
          </Field>
          <div className="accounts-dialog-actions">
            <Button onClick={() => setViewForm(null)}>Cancel</Button>
            <Button type="submit" variant="primary" loading={busy}>
              Save
            </Button>
          </div>
        </form>
      </Dialog>
    </section>
  );
}
