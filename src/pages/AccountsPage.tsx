/**
 * Accounts page: a keyboard-navigable tree table of the double-entry account tree with
 * natural-sign balances as of a date, plus add/edit/archive, opening balances, reconcile
 * summaries, saved views and register navigation. Data access goes through `repos` and the
 * core public entry only.
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Archive, BookOpen, CheckCheck, FileText, Pencil, Plus, Scale } from "lucide-react";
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
  setOpeningBalance,
  validateAccountViewCriteria,
  type AccountSubtype,
  type AccountViewCriteria,
  type AccountViewRef,
  type AccountViewSort,
  type SavedAccountView,
  type AccountTaxLineMapping,
  type AccountTreeNode,
  type AccountType,
  type LedgerAccount,
  type ReconcileSummary,
  type Repositories,
  type TaxLine,
} from "../core";
import { formatCents, parseCurrencyToCents } from "../ui-format";
import { AccountFormDialog } from "./accounts/AccountFormDialog";
import { AccountTreeGrid, type TaxTag } from "./accounts/AccountTreeGrid";
import { OpeningBalanceDialog } from "./accounts/OpeningBalanceDialog";
import { TaxLinesDialog, type TaxLineRow } from "./accounts/TaxLinesDialog";
import { ViewsBar } from "./accounts/ViewsBar";
import {
  cloneCriteria,
  definitionOf,
  EMPTY_FORM,
  type AccountFormState,
  descendantIds,
  flattenVisible,
  isProtected,
  isRoot,
  PRESET_ALL_REF,
  SUBTYPES_BY_TYPE,
  taxLineShortLabel,
  toUiErrorMessage,
  TOTAL_LABELS,
} from "./accounts/account-utils";
import { TOGGLEABLE_COLUMNS, useAccountColumns } from "./accounts/use-account-columns";

export interface AccountsPageProps {
  repos: Repositories;
  /** Called with the account id when the user opens an account's register. */
  onOpenRegister: (accountId: number) => void;
  /** Opens the Reconcile page for an account; the Reconcile button renders only when given. */
  onReconcile?: (accountId: number) => void;
}

type FormMode = { kind: "add" } | { kind: "edit"; accountId: number } | null;

const NAME_ONLY_COLUMNS = TOGGLEABLE_COLUMNS.map((c) => ({ id: c.id as string, label: c.label }));

export function AccountsPage({ repos, onOpenRegister, onReconcile }: AccountsPageProps) {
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
  const [taxLoaded, setTaxLoaded] = useState(false);
  const [taxError, setTaxError] = useState<string | null>(null);
  const [taxSaveError, setTaxSaveError] = useState<string | null>(null);
  const [taxDialogOpen, setTaxDialogOpen] = useState(false);

  const [formMode, setFormMode] = useState<FormMode>(null);
  const [form, setForm] = useState<AccountFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [archiveConfirmId, setArchiveConfirmId] = useState<number | null>(null);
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
        setError(null);
      } catch (e) {
        if (!cancelled) setError(toUiErrorMessage(e));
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
        setTaxLoaded(true);
        setTaxError(null);
      } catch (e) {
        if (cancelled) return;
        setTaxLines([]);
        setTaxMappings([]);
        setTaxLoaded(false);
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
  const taxLineGroups = useMemo(() => {
    const groups = new Map<string, TaxLine[]>();
    for (const line of taxLines) {
      const group = groups.get(line.form);
      if (group === undefined) groups.set(line.form, [line]);
      else group.push(line);
    }
    return Array.from(groups, ([formName, lines]) => ({ form: formName, lines }));
  }, [taxLines]);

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
      resolveAccountView(
        tree,
        { ...cloneCriteria(EMPTY_ACCOUNT_VIEW_CRITERIA), includeArchived: true },
        DEFAULT_ACCOUNT_VIEW_SORT,
      ).rows.filter((row) => row.account.parent_id !== null),
    [tree],
  );
  // Picker options use the tree's own predicate (matchAccountView via resolveAccountView) with
  // the picked ids ignored, so they respect every other active filter.
  const pickRows = useMemo(
    () =>
      resolveAccountView(tree, { ...criteria, accountIds: [] }, DEFAULT_ACCOUNT_VIEW_SORT, {
        reconciledCents,
      }).rows.filter((row) => row.matched && row.account.parent_id !== null),
    [tree, criteria, reconciledCents],
  );
  const pickLabels = useMemo(
    () => Object.fromEntries(allPickRows.map((row) => [String(row.account.id), row.path])),
    [allPickRows],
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

  const editingAccount =
    formMode?.kind === "edit" ? (accountsById.get(formMode.accountId) ?? null) : null;

  /** Valid parents: non-placeholder accounts, or a root; never archived. */
  const parentOptions = useMemo(() => {
    const excluded =
      editingAccount === null ? new Set<number>() : descendantIds(accounts, editingAccount.id);
    return accounts.filter(
      (account) =>
        !excluded.has(account.id) &&
        (editingAccount === null || account.type === editingAccount.type) &&
        // The current parent always stays selectable so the picker never hides it.
        ((!account.archived && (!account.placeholder || isRoot(account))) ||
          account.id === editingAccount?.parent_id),
    );
  }, [accounts, editingAccount]);

  const selectedParent = accountsById.get(Number(form.parentId)) ?? null;
  const formType: AccountType | null =
    editingAccount !== null ? editingAccount.type : (selectedParent?.type ?? null);
  const subtypeChoices = formType === null ? undefined : SUBTYPES_BY_TYPE[formType];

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

  function openAddForm() {
    setError(null);
    setTaxSaveError(null);
    setStatus(null);
    setFormError(null);
    const parentOk =
      selected !== null && !selected.archived && (!selected.placeholder || isRoot(selected));
    setForm({ ...EMPTY_FORM, parentId: parentOk ? String(selected.id) : "" });
    setFormMode({ kind: "add" });
  }

  function openEditForm(account: LedgerAccount) {
    setError(null);
    setTaxSaveError(null);
    setStatus(null);
    setFormError(null);
    setForm({
      name: account.name,
      parentId: account.parent_id === null ? "" : String(account.parent_id),
      subtype: account.subtype ?? "",
      last4: account.last4 ?? "",
      taxLineId: String(ownTaxLineByAccount.get(account.id) ?? ""),
    });
    setFormMode({ kind: "edit", accountId: account.id });
  }

  function closeForm() {
    setFormMode(null);
    setForm(EMPTY_FORM);
    setFormError(null);
  }

  async function handleSubmitAccount(event: FormEvent) {
    event.preventDefault();
    if (formMode === null || busy) return;
    setFormError(null);
    setTaxSaveError(null);
    setStatus(null);

    const name = form.name.trim();
    if (name.length === 0) {
      setFormError("Account name is required.");
      return;
    }
    const last4 = form.last4.trim();
    if (last4.length > 0 && !/^\d{4}$/.test(last4)) {
      setFormError("Last 4 must be exactly four digits.");
      return;
    }
    if (formType === null || form.parentId === "") {
      setFormError("Choose a parent account.");
      return;
    }
    const subtype = (
      subtypeChoices !== undefined && form.subtype !== "" ? form.subtype : null
    ) as AccountSubtype | null;

    setBusy(true);
    try {
      let savedAccountId: number;
      let previousTaxLineId: number | null = null;
      try {
        if (formMode.kind === "add") {
          const created = await repos.ledger.insertAccount({
            name,
            type: formType,
            subtype,
            parent_id: Number(form.parentId),
            last4: last4.length > 0 ? last4 : null,
          });
          savedAccountId = created.id;
          setSelectedId(created.id);
          setStatus(`Added account "${name}".`);
        } else {
          savedAccountId = formMode.accountId;
          previousTaxLineId = ownTaxLineByAccount.get(formMode.accountId) ?? null;
          await repos.ledger.updateAccount(formMode.accountId, {
            name,
            parent_id: Number(form.parentId),
            ...(subtypeChoices !== undefined ? { subtype } : {}),
            last4: last4.length > 0 ? last4 : null,
          });
          setStatus(`Updated account "${name}".`);
        }
      } catch (e) {
        setStatus(null);
        setFormError(toUiErrorMessage(e));
        return;
      }

      // The account change is committed; a tax-line failure must not undo it. When tax lines
      // failed to load the picker is disabled and empty, so the value never differs from "none".
      const wanted = form.taxLineId === "" ? null : Number(form.taxLineId);
      if (wanted !== previousTaxLineId) {
        try {
          await repos.taxLines.setAccountTaxLine(savedAccountId, wanted);
        } catch (e) {
          setTaxSaveError(`Account saved, but the tax line was not saved: ${toUiErrorMessage(e)}`);
        }
      }
      closeForm();
      setRefresh((n) => n + 1);
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmArchive(account: LedgerAccount) {
    setError(null);
    setStatus(null);
    try {
      await repos.ledger.archiveAccount(account.id);
      setArchiveConfirmId(null);
      setStatus(`Archived account "${account.name}".`);
      setRefresh((n) => n + 1);
    } catch (e) {
      setArchiveConfirmId(null);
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

  const archiveTarget =
    archiveConfirmId === null ? null : (accountsById.get(archiveConfirmId) ?? null);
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

  return (
    <section className="page accounts-page">
      <PageHeader
        title="Accounts"
        subtitle="Your account tree and balances."
        actions={
          <ColumnChooser
            columns={NAME_ONLY_COLUMNS}
            visible={visibleColumns}
            onChange={setVisibleColumns}
          />
        }
      />

      {pageError !== null ? <InlineAlert tone="error">{pageError}</InlineAlert> : null}
      {status !== null ? <InlineAlert tone="success">{status}</InlineAlert> : null}
      {taxSaveError !== null ? <InlineAlert tone="error">{taxSaveError}</InlineAlert> : null}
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
          label="Edit"
          icon={<Pencil size={16} />}
          disabled={selected === null || protectedSelected}
          title={
            selected === null
              ? needsSelection
              : protectedSelected
                ? "Root and system accounts cannot be edited."
                : `Edit ${selected.name}`
          }
          onClick={() => selected !== null && openEditForm(selected)}
        />
        <ToolbarButton
          label="New"
          icon={<Plus size={16} />}
          title="Add an account (the selected account is preselected as the parent)"
          onClick={openAddForm}
        />
        <ToolbarButton
          label="Archive"
          icon={<Archive size={16} />}
          disabled={selected === null || protectedSelected || selected.archived}
          title={
            selected === null
              ? needsSelection
              : protectedSelected
                ? "Root and system accounts cannot be archived."
                : selected.archived
                  ? "This account is already archived."
                  : `Archive ${selected.name}`
          }
          onClick={() => selected !== null && setArchiveConfirmId(selected.id)}
        />
        {onReconcile !== undefined ? (
          <ToolbarButton
            label="Reconcile"
            icon={<CheckCheck size={16} />}
            disabled={!selectedReconcilable}
            title={
              selected === null
                ? needsSelection
                : selectedReconcilable
                  ? `Reconcile ${selected.name}`
                  : "Only asset and liability accounts that are not placeholders can be reconciled."
            }
            onClick={() => selected !== null && onReconcile(selected.id)}
          />
        ) : null}
        <ToolbarButton
          label="Opening balance"
          icon={<Scale size={16} />}
          title="Set an opening balance"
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

      {formMode !== null ? (
        <AccountFormDialog
          mode={formMode.kind}
          form={form}
          onChange={setForm}
          accountsById={accountsById}
          parentOptions={parentOptions}
          editingAccount={editingAccount}
          formType={formType}
          subtypeChoices={subtypeChoices}
          taxLineGroups={taxLineGroups}
          taxLoaded={taxLoaded}
          error={formError}
          busy={busy}
          onSubmit={(e) => void handleSubmitAccount(e)}
          onCancel={closeForm}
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

      <ConfirmDialog
        open={archiveTarget !== null}
        title="Archive account"
        message={`Archive ${archiveTarget?.name ?? ""}?`}
        confirmLabel="Confirm archive"
        cancelLabel="Keep"
        tone="danger"
        onConfirm={() => archiveTarget !== null && void handleConfirmArchive(archiveTarget)}
        onCancel={() => setArchiveConfirmId(null)}
      />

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
