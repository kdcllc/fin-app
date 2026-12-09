/**
 * Accounts page: the double-entry account tree with natural-sign balances as of
 * a date, plus add/edit/archive, opening balances, and register navigation.
 * Data access goes through `repos` and the core public entry only.
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  DatabaseLockedError,
  EntityInUseError,
  ForeignKeyViolationError,
  ValidationError,
  ACCOUNT_VIEW_PRESETS,
  DEFAULT_ACCOUNT_VIEW_SORT,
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
  type AccountViewSortKey,
  type SavedAccountView,
  type AccountTaxLineMapping,
  type AccountTreeNode,
  type AccountType,
  type LedgerAccount,
  type ReconcileSummary,
  type Repositories,
  type TaxLine,
} from "../core";
import { formatReportDollars } from "./report-charts";

export interface AccountsPageProps {
  repos: Repositories;
  /** Called with the account id when the user opens an account's register. */
  onOpenRegister: (accountId: number) => void;
  /** Opens the Reconcile page for an account; the Reconcile button renders only when given. */
  onReconcile?: (accountId: number) => void;
}

type FormMode = { kind: "add" } | { kind: "edit"; accountId: number } | null;

interface AccountFormState {
  name: string;
  parentId: string;
  subtype: string;
  last4: string;
  taxLineId: string;
}

const EMPTY_FORM: AccountFormState = {
  name: "",
  parentId: "",
  subtype: "",
  last4: "",
  taxLineId: "",
};

const SUBTYPES_BY_TYPE: Partial<Record<AccountType, readonly AccountSubtype[]>> = {
  ASSET: ["bank", "cash", "savings"],
  LIABILITY: ["credit_card", "loan"],
};

function toUiErrorMessage(error: unknown): string {
  if (error instanceof DatabaseLockedError) {
    return "Database is locked by another program — most likely an external SQLite tool has this book file open. Close it, then try again.";
  }
  if (
    error instanceof ValidationError ||
    error instanceof ForeignKeyViolationError ||
    error instanceof EntityInUseError
  ) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** Same rules as `parseCurrencyToCents` in PaymentsPage.tsx (duplicated: that one is module-private). */
function parseCurrencyToCents(input: string): number | null {
  const normalized = input.trim().replace(/[$,\s]/g, "");
  if (normalized.length === 0) return null;

  const match = normalized.match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/);
  if (!match) return null;

  const sign = match[1] === "-" ? -1 : 1;
  const dollars = Number.parseInt(match[2], 10);
  const centsRaw = match[3] ?? "";
  const cents = Number.parseInt(centsRaw.padEnd(2, "0") || "0", 10);

  if (!Number.isInteger(dollars) || !Number.isInteger(cents)) return null;
  const total = sign * (dollars * 100 + cents);
  return Number.isSafeInteger(total) ? total : null;
}

/** `<form abbreviation> <line>` (e.g. "Sch A 8a"); forms without a line show the form name. */
function taxLineShortLabel(taxLine: TaxLine): string {
  if (taxLine.line === null) return taxLine.form;
  return `${taxLine.form.replace(/^Schedule /, "Sch ")} ${taxLine.line}`;
}

function taxLineOptionText(taxLine: TaxLine): string {
  return taxLine.line === null ? taxLine.label : `${taxLine.line} — ${taxLine.label}`;
}

function isRoot(account: LedgerAccount): boolean {
  return account.parent_id === null;
}

function isProtected(account: LedgerAccount): boolean {
  return isRoot(account) || account.system_role !== null;
}

function describeSubtype(subtype: AccountSubtype | null): string {
  return subtype === null ? "" : subtype.replace("_", " ");
}

const TYPE_FILTERS: ReadonlyArray<{ value: AccountType; label: string }> = [
  { value: "ASSET", label: "Asset" },
  { value: "LIABILITY", label: "Liability" },
  { value: "INCOME", label: "Income" },
  { value: "EXPENSE", label: "Expense" },
  { value: "EQUITY", label: "Equity" },
];

const SUBTYPE_FILTERS: ReadonlyArray<{ value: AccountSubtype | "none"; label: string }> = [
  { value: "bank", label: "Bank" },
  { value: "cash", label: "Cash" },
  { value: "savings", label: "Savings" },
  { value: "credit_card", label: "Credit card" },
  { value: "loan", label: "Loan" },
  { value: "none", label: "No subtype" },
];

const SORT_OPTIONS: ReadonlyArray<{ value: AccountViewSortKey; label: string }> = [
  { value: "tree", label: "Tree" },
  { value: "name", label: "Name" },
  { value: "balance", label: "Balance" },
  { value: "type", label: "Type" },
];

const TOTAL_LABELS: Record<AccountType, string> = {
  ASSET: "Assets",
  LIABILITY: "Liabilities",
  INCOME: "Income",
  EXPENSE: "Expenses",
  EQUITY: "Equity",
};

const PRESET_ALL_REF: AccountViewRef = { kind: "preset", id: "all" };

function refValue(ref: AccountViewRef): string {
  return `${ref.kind}:${ref.id}`;
}

function parseRefValue(value: string): AccountViewRef | null {
  const [kind, id] = value.split(":");
  if (kind === "preset") {
    const found = ACCOUNT_VIEW_PRESETS.find((p) => p.id === id);
    return found ? { kind: "preset", id: found.id } : null;
  }
  if (kind === "saved" && Number.isSafeInteger(Number(id)))
    return { kind: "saved", id: Number(id) };
  return null;
}

function cloneCriteria(criteria: AccountViewCriteria): AccountViewCriteria {
  return {
    ...criteria,
    types: [...criteria.types],
    subtypes: [...criteria.subtypes],
    accountIds: [...criteria.accountIds],
  };
}

function toggled<T>(list: readonly T[], value: T, on: boolean): T[] {
  const without = list.filter((item) => item !== value);
  return on ? [...without, value] : without;
}

/** The stored definition of a view reference, or null when a saved view is missing. */
function definitionOf(
  ref: AccountViewRef,
  saved: SavedAccountView[],
): { criteria: AccountViewCriteria; sort: AccountViewSort } | null {
  if (ref.kind === "preset") {
    const preset = ACCOUNT_VIEW_PRESETS.find((p) => p.id === ref.id);
    return preset ? { criteria: preset.criteria, sort: DEFAULT_ACCOUNT_VIEW_SORT } : null;
  }
  const view = saved.find((v) => v.id === ref.id);
  return view ? { criteria: view.criteria, sort: view.sort } : null;
}

function accountPath(account: LedgerAccount, byId: Map<number, LedgerAccount>): string {
  const names: string[] = [];
  const seen = new Set<number>();
  let current: LedgerAccount | undefined = account;
  while (current !== undefined && !seen.has(current.id)) {
    seen.add(current.id);
    names.unshift(current.name);
    current = current.parent_id === null ? undefined : byId.get(current.parent_id);
  }
  return names.join(" : ");
}

/** The account and every descendant id (used to keep cycles out of the parent picker). */
function descendantIds(accounts: LedgerAccount[], rootId: number): Set<number> {
  const ids = new Set<number>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const account of accounts) {
      if (account.parent_id !== null && ids.has(account.parent_id) && !ids.has(account.id)) {
        ids.add(account.id);
        grew = true;
      }
    }
  }
  return ids;
}

export function AccountsPage({ repos, onOpenRegister, onReconcile }: AccountsPageProps) {
  const [asOf, setAsOf] = useState(() => formatLocalIsoDate(new Date()));
  const [criteria, setCriteria] = useState<AccountViewCriteria>(() =>
    cloneCriteria(EMPTY_ACCOUNT_VIEW_CRITERIA),
  );
  const [sort, setSort] = useState<AccountViewSort>(DEFAULT_ACCOUNT_VIEW_SORT);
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

  const [formMode, setFormMode] = useState<FormMode>(null);
  const [form, setForm] = useState<AccountFormState>(EMPTY_FORM);
  const [archiveConfirmId, setArchiveConfirmId] = useState<number | null>(null);

  const [openingAccountId, setOpeningAccountId] = useState("");
  const [openingDate, setOpeningDate] = useState(() => formatLocalIsoDate(new Date()));
  const [openingAmount, setOpeningAmount] = useState("");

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
    return Array.from(groups, ([form, lines]) => ({ form, lines }));
  }, [taxLines]);

  /** Name of the nearest ancestor that has its own tax-line mapping. */
  function taxLineSourceName(account: LedgerAccount): string | null {
    const seen = new Set<number>([account.id]);
    let current = account.parent_id === null ? undefined : accountsById.get(account.parent_id);
    while (current !== undefined && !seen.has(current.id)) {
      if (ownTaxLineByAccount.has(current.id)) return current.name;
      seen.add(current.id);
      current = current.parent_id === null ? undefined : accountsById.get(current.parent_id);
    }
    return null;
  }

  const resolved = useMemo(() => resolveAccountView(tree, criteria, sort), [tree, criteria, sort]);
  const rows = resolved.rows;
  const pickRows = useMemo(
    () =>
      resolveAccountView(
        tree,
        { ...cloneCriteria(EMPTY_ACCOUNT_VIEW_CRITERIA), includeArchived: true },
        DEFAULT_ACCOUNT_VIEW_SORT,
      ).rows.filter(
        (row) =>
          row.account.parent_id !== null && (criteria.includeArchived || !row.account.archived),
      ),
    [tree, criteria.includeArchived],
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

  function patchCriteria(patch: Partial<AccountViewCriteria>) {
    setCriteria((prev) => ({ ...prev, ...patch }));
  }

  async function persistViewState(ref: AccountViewRef, nextSort: AccountViewSort) {
    try {
      await repos.accountViews.setState({ ref, sort: nextSort });
    } catch {
      // Best-effort: remembering the last view/sort is a convenience (fails in read-only books).
    }
  }

  function selectView(ref: AccountViewRef, list: SavedAccountView[] = savedViews) {
    const def = definitionOf(ref, list) ?? definitionOf(PRESET_ALL_REF, list);
    if (def === null) return;
    setViewRef(ref);
    setCriteria(cloneCriteria(def.criteria));
    setSort(def.sort);
    setViewForm(null);
    setConfirmingDeleteView(false);
    void persistViewState(ref, def.sort);
  }

  function changeSort(next: AccountViewSort) {
    setSort(next);
    void persistViewState(effectiveRef, next);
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
    if (viewForm === null) return;
    setViewFormError(null);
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
      else setError(toUiErrorMessage(e));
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
    setForm(EMPTY_FORM);
    setFormMode({ kind: "add" });
  }

  function openEditForm(account: LedgerAccount) {
    setError(null);
    setTaxSaveError(null);
    setStatus(null);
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
  }

  async function handleSubmitAccount(event: FormEvent) {
    event.preventDefault();
    if (formMode === null) return;
    setError(null);
    setTaxSaveError(null);
    setStatus(null);

    const name = form.name.trim();
    if (name.length === 0) {
      setError("Account name is required.");
      return;
    }
    const last4 = form.last4.trim();
    if (last4.length > 0 && !/^\d{4}$/.test(last4)) {
      setError("Last 4 must be exactly four digits.");
      return;
    }
    if (formType === null || form.parentId === "") {
      setError("Choose a parent account.");
      return;
    }
    const subtype = (
      subtypeChoices !== undefined && form.subtype !== "" ? form.subtype : null
    ) as AccountSubtype | null;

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
      setError(toUiErrorMessage(e));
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

  async function handleSetOpeningBalance(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setStatus(null);

    if (openingAccountId === "") {
      setError("Choose an account for the opening balance.");
      return;
    }
    const cents = parseCurrencyToCents(openingAmount);
    if (cents === null) {
      setError("Enter the opening balance as a dollar amount such as 1234.56.");
      return;
    }
    try {
      await setOpeningBalance(repos.ledger, Number(openingAccountId), openingDate, cents);
      setStatus(
        cents === 0
          ? "Opening balance cleared."
          : `Opening balance set to ${formatReportDollars(cents)}.`,
      );
      setOpeningAmount("");
      setRefresh((n) => n + 1);
    } catch (e) {
      setError(toUiErrorMessage(e));
    }
  }

  return (
    <section className="page">
      <h1>Accounts</h1>
      <p className="muted">Your account tree and balances.</p>

      {(error ?? viewsError) !== null && (
        <p className="error" role="alert">
          {error ?? viewsError}
        </p>
      )}
      {status !== null && <p role="status">{status}</p>}
      {taxSaveError !== null && (
        <p className="error" role="alert">
          {taxSaveError}
        </p>
      )}
      {taxError !== null && (
        <p className="error" role="alert">
          Tax lines are unavailable: {taxError}
        </p>
      )}

      <div className="toolbar">
        <label>
          As of <input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
        </label>{" "}
        <button type="button" onClick={openAddForm}>
          Add account
        </button>
      </div>

      <div className="toolbar view-bar">
        <select
          aria-label="Account view"
          value={refValue(effectiveRef)}
          onChange={(e) => {
            const ref = parseRefValue(e.target.value);
            if (ref !== null) selectView(ref);
          }}
        >
          <optgroup label="Presets">
            {ACCOUNT_VIEW_PRESETS.map((p) => (
              <option key={p.id} value={`preset:${p.id}`}>
                {p.name}
              </option>
            ))}
          </optgroup>
          {savedViews.length > 0 && (
            <optgroup label="Saved views">
              {savedViews.map((v) => (
                <option key={v.id} value={`saved:${v.id}`}>
                  {v.name}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        {modified && (
          <span className="muted" aria-label="View modified">
            Modified
          </span>
        )}{" "}
        <button
          type="button"
          disabled={selectedSaved === null || !modified}
          onClick={() => void handleSaveView()}
        >
          Save view
        </button>{" "}
        <button type="button" onClick={() => openViewForm("create")}>
          Save as new view
        </button>
        {selectedSaved !== null && (
          <>
            {" "}
            <button type="button" onClick={() => openViewForm("rename")}>
              Rename view
            </button>{" "}
            <button
              type="button"
              onClick={() => {
                setViewForm(null);
                setConfirmingDeleteView(true);
              }}
            >
              Delete view
            </button>
          </>
        )}
        {confirmingDeleteView && selectedSaved !== null && (
          <span role="group" aria-label="Confirm delete view">
            {" "}
            Delete view {selectedSaved.name}?{" "}
            <button type="button" onClick={() => void handleDeleteView()}>
              Delete
            </button>{" "}
            <button type="button" onClick={() => setConfirmingDeleteView(false)}>
              Keep
            </button>
          </span>
        )}
      </div>

      {viewForm !== null && (
        <form
          onSubmit={handleSubmitViewForm}
          aria-label={viewForm === "create" ? "Save view form" : "Rename view form"}
        >
          <label>
            View name{" "}
            <input
              type="text"
              value={viewName}
              maxLength={80}
              onChange={(e) => setViewName(e.target.value)}
            />
          </label>{" "}
          <button type="submit">Save</button>{" "}
          <button type="button" onClick={() => setViewForm(null)}>
            Cancel
          </button>
          {viewFormError !== null && (
            <p className="error" role="alert">
              {viewFormError}
            </p>
          )}
        </form>
      )}

      <div className="filter-bar" role="group" aria-label="Account filters">
        {TYPE_FILTERS.map(({ value, label }) => (
          <label key={value}>
            <input
              type="checkbox"
              checked={criteria.types.includes(value)}
              onChange={(e) =>
                patchCriteria({ types: toggled(criteria.types, value, e.target.checked) })
              }
            />{" "}
            {label}
          </label>
        ))}
        {SUBTYPE_FILTERS.map(({ value, label }) => (
          <label key={value}>
            <input
              type="checkbox"
              checked={criteria.subtypes.includes(value)}
              onChange={(e) =>
                patchCriteria({ subtypes: toggled(criteria.subtypes, value, e.target.checked) })
              }
            />{" "}
            {label}
          </label>
        ))}
        <input
          type="search"
          aria-label="Search accounts"
          placeholder="Search accounts"
          maxLength={200}
          value={criteria.search}
          onChange={(e) => patchCriteria({ search: e.target.value })}
        />
        <select
          multiple
          aria-label="Pick accounts"
          value={criteria.accountIds.map(String)}
          onChange={(e) =>
            patchCriteria({
              accountIds: Array.from(e.target.selectedOptions, (o) => Number(o.value)),
            })
          }
        >
          {pickRows.map((row) => (
            <option key={row.account.id} value={row.account.id}>
              {row.path}
            </option>
          ))}
        </select>
        <label>
          <input
            type="checkbox"
            checked={criteria.hideZero}
            onChange={(e) => patchCriteria({ hideZero: e.target.checked })}
          />{" "}
          Hide zero balances
        </label>
        <label>
          <input
            type="checkbox"
            checked={criteria.includeArchived}
            onChange={(e) => patchCriteria({ includeArchived: e.target.checked })}
          />{" "}
          Show archived
        </label>
        <button
          type="button"
          onClick={() => setCriteria(cloneCriteria(EMPTY_ACCOUNT_VIEW_CRITERIA))}
        >
          Clear filters
        </button>
        <select
          aria-label="Sort accounts"
          value={sort.key}
          onChange={(e) => {
            const key = e.target.value as AccountViewSortKey;
            changeSort({ key, direction: key === "tree" ? "asc" : sort.direction });
          }}
        >
          {SORT_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <button
          type="button"
          aria-label="Sort direction"
          disabled={sort.key === "tree"}
          onClick={() =>
            changeSort({ ...sort, direction: sort.direction === "asc" ? "desc" : "asc" })
          }
        >
          {sort.direction === "asc" ? "Ascending" : "Descending"}
        </button>
      </div>

      {formMode !== null && (
        <form onSubmit={handleSubmitAccount} aria-label="Account form">
          <h2>{formMode.kind === "add" ? "Add account" : "Edit account"}</h2>
          <label>
            Name{" "}
            <input
              type="text"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </label>{" "}
          <label>
            Parent{" "}
            <select
              value={form.parentId}
              onChange={(e) =>
                setForm({
                  ...form,
                  parentId: e.target.value,
                  // Edit mode keeps the type (and so the subtype); add mode may change type.
                  subtype: editingAccount !== null ? form.subtype : "",
                })
              }
            >
              <option value="">Select a parent…</option>
              {parentOptions.map((account) => (
                <option key={account.id} value={account.id}>
                  {accountPath(account, accountsById)}
                  {account.id === editingAccount?.parent_id ? " (current)" : ""}
                </option>
              ))}
            </select>
          </label>{" "}
          <span>Type: {formType ?? "—"}</span>{" "}
          {subtypeChoices !== undefined && (
            <label>
              Subtype{" "}
              <select
                value={form.subtype}
                onChange={(e) => setForm({ ...form, subtype: e.target.value })}
              >
                <option value="">None</option>
                {subtypeChoices.map((subtype) => (
                  <option key={subtype} value={subtype}>
                    {describeSubtype(subtype)}
                  </option>
                ))}
              </select>
            </label>
          )}{" "}
          <label>
            Last 4 digits{" "}
            <input
              type="text"
              inputMode="numeric"
              value={form.last4}
              onChange={(e) => setForm({ ...form, last4: e.target.value })}
            />
          </label>{" "}
          <label>
            Tax line{" "}
            <select
              value={form.taxLineId}
              disabled={!taxLoaded}
              onChange={(e) => setForm({ ...form, taxLineId: e.target.value })}
            >
              <option value="">None</option>
              {taxLineGroups.map((group) => (
                <optgroup key={group.form} label={group.form}>
                  {group.lines.map((line) => (
                    <option key={line.id} value={line.id}>
                      {taxLineOptionText(line)}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>{" "}
          <button type="submit">
            {formMode.kind === "add" ? "Create account" : "Save changes"}
          </button>{" "}
          <button type="button" onClick={closeForm}>
            Cancel
          </button>
        </form>
      )}

      <form onSubmit={handleSetOpeningBalance} aria-label="Opening balance form">
        <h2>Set opening balance</h2>
        <label>
          Opening balance account{" "}
          <select value={openingAccountId} onChange={(e) => setOpeningAccountId(e.target.value)}>
            <option value="">Select an account…</option>
            {openingChoices.map((account) => (
              <option key={account.id} value={account.id}>
                {accountPath(account, accountsById)}
              </option>
            ))}
          </select>
        </label>{" "}
        <label>
          Opening balance date{" "}
          <input type="date" value={openingDate} onChange={(e) => setOpeningDate(e.target.value)} />
        </label>{" "}
        <label>
          Opening balance amount{" "}
          <input
            type="text"
            inputMode="decimal"
            value={openingAmount}
            onChange={(e) => setOpeningAmount(e.target.value)}
          />
        </label>{" "}
        <button type="submit">Set opening balance</button>
      </form>

      {(loading && tree.length === 0) || !viewsReady ? (
        <p className="muted">Loading accounts…</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Account</th>
              <th scope="col">Type</th>
              <th scope="col">Subtype</th>
              <th scope="col">Last 4</th>
              <th scope="col">Balance</th>
              <th scope="col">Rolled-up balance</th>
              <th scope="col">Reconciled balance</th>
              <th scope="col">Last reconciled</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const { account, depth } = row;
              const confirming = archiveConfirmId === account.id;
              const reconcilable = isReconcilable(account.type) && !account.placeholder;
              const summary = summaries.get(account.id);
              return (
                <tr
                  key={account.id}
                  data-account-id={account.id}
                  className={row.matched ? undefined : "account-row--context"}
                >
                  <td
                    style={{ paddingLeft: `${(sort.key === "tree" ? depth : 0) * 1.25 + 0.5}rem` }}
                  >
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => onOpenRegister(account.id)}
                    >
                      {sort.key === "tree" ? account.name : row.path}
                    </button>
                    {account.archived ? <span className="muted"> (archived)</span> : null}
                    {(() => {
                      const taxLineId = effectiveTaxLines.get(account.id) ?? null;
                      const taxLine = taxLineId === null ? undefined : taxLinesById.get(taxLineId);
                      if (taxLine === undefined) return null;
                      const source = ownTaxLineByAccount.has(account.id)
                        ? null
                        : taxLineSourceName(account);
                      return (
                        <>
                          {" "}
                          <small
                            data-testid={`tax-tag-${account.id}`}
                            className={source === null ? undefined : "muted"}
                            title={source === null ? taxLine.label : `Inherited from ${source}`}
                          >
                            {taxLineShortLabel(taxLine)}
                          </small>
                        </>
                      );
                    })()}
                  </td>
                  <td>{account.type}</td>
                  <td>{describeSubtype(account.subtype)}</td>
                  <td>{account.last4 ?? ""}</td>
                  <td data-testid={`own-${account.id}`}>
                    {formatReportDollars(row.own_balance_cents)}
                  </td>
                  <td data-testid={`rolled-${account.id}`}>
                    {formatReportDollars(row.rolled_up_balance_cents)}
                  </td>
                  <td data-testid={`reconciled-${account.id}`}>
                    {reconcilable ? formatReportDollars(summary?.reconciledCents ?? 0) : ""}
                  </td>
                  <td data-testid={`last-reconciled-${account.id}`}>
                    {reconcilable ? (summary?.lastStatementDate ?? "never") : ""}
                  </td>
                  <td>
                    {reconcilable && onReconcile !== undefined && (
                      <>
                        <button
                          type="button"
                          aria-label={`Reconcile ${account.name}`}
                          onClick={() => onReconcile(account.id)}
                        >
                          Reconcile
                        </button>{" "}
                      </>
                    )}
                    {isProtected(account) ? null : confirming ? (
                      <span role="group" aria-label={`Confirm archive ${account.name}`}>
                        Archive {account.name}?{" "}
                        <button type="button" onClick={() => void handleConfirmArchive(account)}>
                          Confirm archive
                        </button>{" "}
                        <button type="button" onClick={() => setArchiveConfirmId(null)}>
                          Keep
                        </button>
                      </span>
                    ) : (
                      <>
                        <button
                          type="button"
                          aria-label={`Edit ${account.name}`}
                          onClick={() => openEditForm(account)}
                        >
                          Edit
                        </button>{" "}
                        {!account.archived && (
                          <button
                            type="button"
                            aria-label={`Archive ${account.name}`}
                            onClick={() => setArchiveConfirmId(account.id)}
                          >
                            Archive
                          </button>
                        )}
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {viewsReady && (
        <div className="view-totals" role="group" aria-label="View totals">
          {resolved.matchedIds.length === 0 ? (
            <p className="muted">No accounts match this view.</p>
          ) : (
            <ul>
              {resolved.totals.byType.map((t) => (
                <li key={t.type}>
                  {TOTAL_LABELS[t.type]}: {formatReportDollars(t.total_cents)}
                </li>
              ))}
              {resolved.totals.net_cents !== null && (
                <li>Net: {formatReportDollars(resolved.totals.net_cents)}</li>
              )}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
