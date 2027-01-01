import { useEffect, useMemo, useState } from "react";
import {
  DatabaseLockedError,
  listActivityYears,
  listEntityActivity,
  EntityInUseError,
  ForeignKeyViolationError,
  PayeeMergeError,
  ValidationError,
  reopenAccount,
  type Account,
  type Category,
  type EntityActivity,
  type EntityActivitySummary,
  type EntityPeriod,
  type LedgerAccount,
  type Payee,
  type Repositories,
} from "../core";
import {
  ConfirmDialog,
  InlineAlert,
  PageHeader,
  TabPanel,
  Tabs,
  Toast,
  TOAST_LONG_DURATION_MS,
  type TabItem,
} from "../components";
import { formatPeriodLabel } from "./entities/entity-search";
import { EntityPeriodControl } from "./entities/EntityPeriodControl";
import { AccountsTab } from "./entities/AccountsTab";
import { CategoriesTab } from "./entities/CategoriesTab";
import { PayeesTab } from "./entities/PayeesTab";
import {
  CategoryFormDialog,
  MergePayeeDialog,
  PayeeFormDialog,
} from "./entities/EntityFormDialogs";
import {
  EMPTY_CATEGORY_FORM,
  EMPTY_PAYEE_FORM,
  type CategoryFormState,
  type PayeeFormState,
} from "./entities/entity-forms";
import { ALL_TIME, type EntityActivityView, type EntityTabCommon } from "./entities/entity-list";
import { KIND_LABEL, type EntityKind, type EntitySortKey } from "./entities/entity-types";
import { AccountDetailsDialog, type AccountDetailsTarget } from "./accounts/AccountDetailsDialog";
import { CloseAccountDialog } from "./accounts/CloseAccountDialog";
import { useBookReadOnly } from "../book-access";
import { useAccountChangeSync } from "../account-changes";
import { BUILT_IN_MODULES } from "../modules/built-in";
import { categorySettings, categoryTab } from "../modules/registry";
import type { CategoryGrouping, OpenPage } from "../modules/types";
import { useCategoryMerge } from "./categories/useCategoryMerge";
import { useInstalledModules } from "../modules/use-installed-modules";

const ACCOUNT_PARENT_TYPES = ["ASSET", "LIABILITY"] as const;

interface EntityManagementPageProps {
  repos: Repositories;
  /** Opens another page of the app; the form links to Business settings when it is given. */
  onOpenPage?: OpenPage;
}

type ActivityState =
  | { key: string; status: "ready"; summary: EntityActivitySummary }
  | { key: string; status: "error"; message: string };

type LoadState = "idle" | "loading";

const ENTITY_TABS: TabItem[] = [
  { id: "payee", label: "Payees", pinned: true },
  { id: "account", label: "Accounts", pinned: true },
  { id: "category", label: "Categories", pinned: true },
];

interface PendingDelete {
  kind: EntityKind;
  id: number;
  name: string;
}

const TABS_ID_PREFIX = "entities";

function toUiErrorMessage(error: unknown): string {
  if (error instanceof ValidationError) return error.message;
  if (error instanceof EntityInUseError) return error.message;
  if (error instanceof PayeeMergeError) return error.message;
  if (error instanceof ForeignKeyViolationError) {
    return "A selected default reference is invalid. Choose an existing account/category and try again.";
  }
  if (error instanceof DatabaseLockedError) {
    return "Database is locked by another program — most likely an external SQLite tool (for example the sqlite3 CLI or DB Browser) has this book file open. Close it, then try again.";
  }
  return error instanceof Error ? error.message : String(error);
}

/** The Uncategorized system category; a book without one simply has none to show. */
async function loadUncategorized(repos: Repositories): Promise<LedgerAccount | null> {
  try {
    return await repos.ledger.getSystemAccount("uncategorized");
  } catch {
    return null;
  }
}

function parseOptionalId(raw: string): number | null {
  if (raw === "") return null;
  const value = Number.parseInt(raw, 10);
  return Number.isInteger(value) ? value : null;
}

export function EntityManagementPage({ repos, onOpenPage }: EntityManagementPageProps) {
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<EntityKind>("payee");
  const readOnly = useBookReadOnly();
  const { installedIds } = useInstalledModules(repos);
  const activeSettings = useMemo(
    () => categorySettings(BUILT_IN_MODULES.filter((m) => installedIds.has(m.id))),
    [installedIds],
  );
  const moduleTab = useMemo(
    () => categoryTab(BUILT_IN_MODULES.filter((m) => installedIds.has(m.id))),
    [installedIds],
  );
  const [grouping, setGrouping] = useState<{ tab: unknown; value: CategoryGrouping } | null>(null);
  const [groupingFailed, setGroupingFailed] = useState(false);
  const [groupVersion, setGroupVersion] = useState(0);
  const [revealKey, setRevealKey] = useState(0);
  // Short text per setting and category id; refreshed after the list or a setting changes.
  const [settingLabels, setSettingLabels] = useState<Map<string, ReadonlyMap<number, string>>>(
    new Map(),
  );
  const [settingLabelsFailed, setSettingLabelsFailed] = useState(false);
  const [settingVersion, setSettingVersion] = useState(0);
  const [formDialog, setFormDialog] = useState<Exclude<EntityKind, "account"> | null>(null);
  const [accountTarget, setAccountTarget] = useState<AccountDetailsTarget | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [mergeSource, setMergeSource] = useState<Payee | null>(null);
  const [closeTarget, setCloseTarget] = useState<{
    kind: EntityKind;
    account: LedgerAccount;
  } | null>(null);
  const [showClosed, setShowClosed] = useState({ account: false, category: false });

  const [payees, setPayees] = useState<Payee[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [uncategorized, setUncategorized] = useState<LedgerAccount | null>(null);
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  // A background reload that failed: the lists may be out of date (cleared by the next success).
  const [refreshFailed, setRefreshFailed] = useState(false);

  const [payeeForm, setPayeeForm] = useState<PayeeFormState>(EMPTY_PAYEE_FORM);
  const [categoryForm, setCategoryForm] = useState<CategoryFormState>(EMPTY_CATEGORY_FORM);

  const [queries, setQueries] = useState<Record<EntityKind, string>>({
    payee: "",
    account: "",
    category: "",
  });
  const [sortKeys, setSortKeys] = useState<Record<EntityKind, EntitySortKey>>({
    payee: "name",
    account: "name",
    category: "name",
  });
  const [selectedIds, setSelectedIds] = useState<Record<EntityKind, number | null>>({
    payee: null,
    account: null,
    category: null,
  });
  const currentYear = useMemo(() => new Date().getFullYear(), []);
  // The period always starts at the current year when the page mounts.
  const [period, setPeriod] = useState<EntityPeriod>({ kind: "year", year: currentYear });
  const [showInactive, setShowInactive] = useState(false);
  const [showArchivedPayees, setShowArchivedPayees] = useState(false);
  const [showDuplicatePayees, setShowDuplicatePayees] = useState(false);
  const [activityYears, setActivityYears] = useState<number[]>([]);
  const [activityVersion, setActivityVersion] = useState(0);
  const [activity, setActivity] = useState<ActivityState | null>(null);
  const activityKey = `${JSON.stringify(period)}:${activityVersion}`;
  // Anything not settled for the current key (earlier period, in flight) counts as loading.
  const activityNow = activity?.key === activityKey ? activity : null;
  // While a newer request for the same period is in flight (a reload after an edit), keep
  // rendering the last ready result. A different period never shows the old period's rows
  // under the new heading: it shows the loading state until its own result arrives.
  const shownActivity =
    activityNow ??
    (activity?.status === "ready" && activity.key.startsWith(`${JSON.stringify(period)}:`)
      ? activity
      : null);
  const activityMaps = useMemo(() => {
    const byId = (list: EntityActivity[]) => new Map(list.map((a) => [a.id, a]));
    return shownActivity?.status === "ready"
      ? {
          payee: byId(shownActivity.summary.payees),
          category: byId(shownActivity.summary.categories),
        }
      : null;
  }, [shownActivity]);
  const activityView = (kind: "payee" | "category"): EntityActivityView => ({
    map: activityMaps?.[kind],
    loading: activityNow === null,
    error: activityNow?.status === "error" ? activityNow.message : null,
  });

  /** `quiet` reloads for a change made elsewhere: no spinner, and any message stays. */
  async function reloadEntities(quiet = false) {
    if (!quiet) {
      setLoadState("loading");
      setError(null);
    }
    try {
      const [nextPayees, nextAccounts, nextCategories, nextUncategorized] = await Promise.all([
        repos.payees.list({ includeArchived: true }),
        repos.accounts.list({ includeArchived: true }),
        repos.categories.list({ includeArchived: true }),
        loadUncategorized(repos),
      ]);
      setPayees(nextPayees);
      setAccounts(nextAccounts);
      setCategories(nextCategories);
      setUncategorized(nextUncategorized);
      setLoadFailure(null);
      setRefreshFailed(false);
      setActivityVersion((n) => n + 1);
    } catch (e) {
      if (!quiet) {
        setError(toUiErrorMessage(e));
        setLoadFailure(toUiErrorMessage(e));
      } else {
        setRefreshFailed(true);
      }
    } finally {
      setLoadState("idle");
    }
  }

  useEffect(() => {
    if (activeSettings.length === 0) return;
    let cancelled = false;
    void Promise.allSettled(activeSettings.map((s) => s.loadLabels(repos))).then((results) => {
      if (cancelled) return;
      const next = new Map<string, ReadonlyMap<number, string>>();
      results.forEach((r, i) => {
        if (r.status === "fulfilled") next.set(activeSettings[i].id, r.value);
      });
      setSettingLabels(next);
      setSettingLabelsFailed(results.some((r) => r.status === "rejected"));
    });
    return () => {
      cancelled = true;
    };
  }, [activeSettings, repos, categories, settingVersion]);

  // Groups and tax lines of the categories, from the module that sorts them.
  useEffect(() => {
    if (moduleTab === null) return;
    let cancelled = false;
    moduleTab.load(repos).then(
      (value) => {
        if (cancelled) return;
        setGrouping({ tab: moduleTab, value });
        setGroupingFailed(false);
      },
      () => {
        if (!cancelled) setGroupingFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [moduleTab, repos, categories, groupVersion]);

  const notifyAccountChange = useAccountChangeSync(() => void reloadEntities(true));

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const [nextPayees, nextAccounts, nextCategories, nextUncategorized] = await Promise.all([
          repos.payees.list({ includeArchived: true }),
          repos.accounts.list({ includeArchived: true }),
          repos.categories.list({ includeArchived: true }),
          loadUncategorized(repos),
        ]);
        if (cancelled) return;

        setPayees(nextPayees);
        setAccounts(nextAccounts);
        setCategories(nextCategories);
        setUncategorized(nextUncategorized);
      } catch (e) {
        if (!cancelled) {
          setError(toUiErrorMessage(e));
          setLoadFailure(toUiErrorMessage(e));
        }
      } finally {
        if (!cancelled) setLoadState("idle");
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [repos]);

  // Years offered by the period control; refreshed with the entity data.
  useEffect(() => {
    let cancelled = false;
    listActivityYears(repos).then(
      (years) => {
        if (!cancelled) setActivityYears(years);
      },
      () => {
        // The control still offers the current year; the activity load surfaces real errors.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [repos, activityVersion]);

  // Period activity. The effect cleanup is the request token: a response for an earlier
  // period (or reload) finds `cancelled` set and is ignored.
  useEffect(() => {
    let cancelled = false;
    listEntityActivity(repos, period).then(
      (summary) => {
        if (!cancelled) setActivity({ key: activityKey, status: "ready", summary });
      },
      (e: unknown) => {
        if (!cancelled)
          setActivity({ key: activityKey, status: "error", message: toUiErrorMessage(e) });
      },
    );
    return () => {
      cancelled = true;
    };
    // `activityKey` encodes `period` and the reload counter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repos, activityKey]);

  function changePeriod(next: EntityPeriod) {
    setPeriod((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
  }

  /** Runs a mutation, then reloads. Resolves true when the mutation succeeded. */
  async function run(action: () => Promise<void>): Promise<boolean> {
    setError(null);
    setStatus(null);
    try {
      await action();
      await reloadEntities();
      return true;
    } catch (e) {
      setError(toUiErrorMessage(e));
      return false;
    }
  }

  async function submitPayeeForm() {
    const ok = await run(async () => {
      const values = {
        name: payeeForm.name,
        default_account_id: parseOptionalId(payeeForm.defaultAccountId),
        default_category_id: parseOptionalId(payeeForm.defaultCategoryId),
        notes: payeeForm.notes.trim() === "" ? null : payeeForm.notes,
      };
      if (payeeForm.editingId === null) {
        await repos.payees.insert(values);
        setStatus("Payee created.");
      } else {
        await repos.payees.update(payeeForm.editingId, values);
        setStatus("Payee updated.");
      }
      setPayeeForm(EMPTY_PAYEE_FORM);
    });
    if (ok) {
      setFormDialog(null);
      // Open pages with payee pickers reload their lists.
      notifyAccountChange();
    }
  }

  async function openNewAccount() {
    setError(null);
    setStatus(null);
    const parentId = await repos.ledger.getSystemAccount("root_asset").then(
      (root) => root?.id ?? null,
      () => null,
    );
    setAccountTarget({ mode: "add", parentId });
  }

  async function handleAccountSaved(result: {
    account: LedgerAccount;
    created: boolean;
    warning: string | null;
  }) {
    setAccountTarget(null);
    setError(null);
    await reloadEntities();
    notifyAccountChange();
    setStatus(`${result.created ? "Added" : "Updated"} account "${result.account.name}".`);
    if (result.warning !== null) setError(result.warning);
  }

  async function submitCategoryForm() {
    let savedId: number | null = null;
    const ok = await run(async () => {
      if (moduleTab !== null) {
        const saved = await moduleTab.saveForm(
          repos,
          categoryForm.editingId,
          { name: categoryForm.name, parentId: parseOptionalId(categoryForm.parentId) },
          { purpose: categoryForm.purpose, taxLine: categoryForm.taxLine },
        );
        savedId = saved.accountId;
      } else if (categoryForm.editingId === null) {
        await repos.categories.insert({
          name: categoryForm.name,
          parent_id: parseOptionalId(categoryForm.parentId),
        });
      } else {
        await repos.categories.update(categoryForm.editingId, {
          name: categoryForm.name,
          parent_id: parseOptionalId(categoryForm.parentId),
        });
      }
      setStatus(categoryForm.editingId === null ? "Category created." : "Category updated.");
      setCategoryForm(EMPTY_CATEGORY_FORM);
    });
    if (ok) {
      setFormDialog(null);
      setGroupVersion((n) => n + 1);
      notifyAccountChange();
      if (savedId !== null && categoryForm.editingId === null) {
        const id: number = savedId;
        setSelectedIds((current) => ({ ...current, category: id }));
        setRevealKey((n) => n + 1);
      }
    }
  }

  async function runPayeeMerge(survivorId: number, sourceId: number) {
    setMergeSource(null);
    await run(async () => {
      const result = await repos.payees.merge(survivorId, sourceId);
      notifyAccountChange();
      setStatus(
        `Payees merged. Reassigned ${result.reassignedPayments} payment${
          result.reassignedPayments === 1 ? "" : "s"
        } and archived the source payee.`,
      );
    });
  }

  function openNew(kind: EntityKind) {
    setError(null);
    setStatus(null);
    if (kind === "account") {
      void openNewAccount();
      return;
    }
    if (kind === "payee") {
      setPayeeForm(EMPTY_PAYEE_FORM);
      setFormDialog(kind);
    } else {
      void openCategoryForm(null, EMPTY_CATEGORY_FORM);
    }
  }

  function startPayeeEdit(payee: Payee) {
    setError(null);
    setStatus(null);
    setPayeeForm({
      editingId: payee.id,
      name: payee.name,
      defaultAccountId: payee.default_account_id === null ? "" : String(payee.default_account_id),
      defaultCategoryId:
        payee.default_category_id === null ? "" : String(payee.default_category_id),
      notes: payee.notes ?? "",
    });
    setFormDialog("payee");
  }

  /** Opens the category form; a module's own fields are loaded first. */
  async function openCategoryForm(id: number | null, base: CategoryFormState) {
    let fields = { purpose: "", taxLine: "" };
    if (moduleTab !== null) {
      try {
        fields = await moduleTab.loadForm(repos, id);
      } catch (e) {
        setError(toUiErrorMessage(e));
        return;
      }
    }
    setCategoryForm({ ...base, ...fields });
    setFormDialog("category");
  }

  function startCategoryEdit(category: Category) {
    setError(null);
    setStatus(null);
    void openCategoryForm(category.id, {
      ...EMPTY_CATEGORY_FORM,
      editingId: category.id,
      name: category.name,
      parentId: category.parent_id === null ? "" : String(category.parent_id),
    });
  }

  function archivePayee(id: number) {
    void run(async () => {
      if (!(await repos.payees.archive(id))) throw new Error("Payee not found.");
      setStatus("Payee archived.");
    }).then((ok) => {
      if (ok) notifyAccountChange();
    });
  }

  function unarchivePayee(id: number) {
    void run(async () => {
      if (!(await repos.payees.unarchive(id))) throw new Error("Payee not found.");
      setStatus("Payee unarchived.");
    }).then((ok) => {
      if (ok) notifyAccountChange();
    });
  }

  /** Accounts and categories close through the shared confirmation, never directly. */
  async function startClose(kind: Exclude<EntityKind, "payee">, id: number) {
    setError(null);
    setStatus(null);
    try {
      const account = await repos.ledger.getAccount(id);
      if (account === null)
        throw new Error(kind === "account" ? "Account not found." : "Category not found.");
      setCloseTarget({ kind, account });
    } catch (e) {
      setError(toUiErrorMessage(e));
    }
  }

  async function handleClosed(kind: EntityKind) {
    setCloseTarget(null);
    await reloadEntities();
    notifyAccountChange();
    setStatus(kind === "account" ? "Account closed." : "Category closed.");
  }

  function reopenEntity(kind: Exclude<EntityKind, "payee">, id: number) {
    void run(async () => {
      await reopenAccount(repos, id);
      setStatus(kind === "account" ? "Account reopened." : "Category reopened.");
    }).then((ok) => {
      if (ok) notifyAccountChange();
    });
  }

  async function confirmDelete() {
    const target = pendingDelete;
    if (!target) return;
    setPendingDelete(null);
    const ok = await run(async () => {
      if (target.kind === "payee") {
        if (!(await repos.payees.delete(target.id))) throw new Error("Payee not found.");
        setStatus("Payee deleted.");
      } else if (target.kind === "account") {
        if (!(await repos.accounts.delete(target.id))) throw new Error("Account not found.");
        setStatus("Account deleted.");
      } else {
        if (!(await repos.categories.delete(target.id))) throw new Error("Category not found.");
        setStatus("Category deleted.");
      }
    });
    // Accounts and payees appear in pickers on other open pages.
    if (ok && (target.kind === "account" || target.kind === "payee")) notifyAccountChange();
  }

  const merge = useCategoryMerge({
    repos,
    categories,
    onChanged: async (targetId) => {
      await reloadEntities(true);
      setGroupVersion((n) => n + 1);
      notifyAccountChange();
      if (targetId !== null) {
        setSelectedIds((current) => ({ ...current, category: targetId }));
      }
    },
  });

  const loading = loadState === "loading";
  // Only a failed load is a load error: a form error in an empty book is not.
  const loadError =
    loading || loadFailure === null || payees.length + accounts.length > 0 ? null : loadFailure;

  function common(kind: EntityKind): EntityTabCommon {
    return {
      repos,
      period: kind === "account" ? ALL_TIME : period,
      periodLabel: formatPeriodLabel(period),
      onShowAllTime: () => changePeriod(ALL_TIME),
      loading,
      loadError,
      onRetry: () => void reloadEntities(),
      readOnly,
      query: queries[kind],
      onQuery: (value) => setQueries((q) => ({ ...q, [kind]: value })),
      selectedId: selectedIds[kind],
      onSelect: (id) => setSelectedIds((current) => ({ ...current, [kind]: id })),
      sortKey: sortKeys[kind],
      onSortKey: (key) => setSortKeys((current) => ({ ...current, [kind]: key })),
      onNew: () => openNew(kind),
      // Open registers hold their own rows: a stale one would save the old category back.
      onChanged: () => {
        void reloadEntities(true);
        notifyAccountChange();
      },
    };
  }

  const dialogError = formDialog !== null && error ? error : null;
  const pageError = formDialog === null ? error : null;

  return (
    <section className="page entity-management-page">
      <PageHeader
        title="Manage Entities"
        subtitle="Create, edit, close or archive, delete, and merge your payees/accounts/categories."
      />

      <Toast
        message={status}
        durationMs={/\d/.test(status ?? "") ? TOAST_LONG_DURATION_MS : undefined}
        onDismiss={() => setStatus(null)}
      />
      {pageError && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {pageError}
        </InlineAlert>
      )}
      {refreshFailed && (
        <InlineAlert tone="warning" onDismiss={() => setRefreshFailed(false)}>
          The lists couldn&apos;t be refreshed and may be out of date.
        </InlineAlert>
      )}

      {/* Stays mounted (hidden on Accounts) so the chosen period survives tab switches. */}
      <div hidden={activeTab === "account"}>
        <EntityPeriodControl
          currentYear={currentYear}
          years={activityYears}
          period={period}
          onChange={changePeriod}
        />
      </div>

      <Tabs
        aria-label="Entity types"
        idPrefix={TABS_ID_PREFIX}
        tabs={ENTITY_TABS}
        selectedId={activeTab}
        onSelect={(id) => setActiveTab(id as EntityKind)}
      />

      <TabPanel idPrefix={TABS_ID_PREFIX} id="payee" selected={activeTab === "payee"}>
        <PayeesTab
          {...common("payee")}
          payees={payees}
          categories={categories}
          activity={activityView("payee")}
          showInactive={showInactive}
          onShowInactive={setShowInactive}
          showArchived={showArchivedPayees}
          onShowArchived={(on) => {
            // The two "only" views exclude each other.
            setShowArchivedPayees(on);
            if (on) setShowDuplicatePayees(false);
          }}
          showDuplicates={showDuplicatePayees}
          onShowDuplicates={(on) => {
            setShowDuplicatePayees(on);
            if (on) setShowArchivedPayees(false);
          }}
          onEdit={startPayeeEdit}
          onArchive={archivePayee}
          onUnarchive={unarchivePayee}
          onMerge={setMergeSource}
          onDelete={(id, name) => setPendingDelete({ kind: "payee", id, name })}
        />
      </TabPanel>

      <TabPanel idPrefix={TABS_ID_PREFIX} id="account" selected={activeTab === "account"}>
        <AccountsTab
          {...common("account")}
          accounts={accounts}
          showClosed={showClosed.account}
          onShowClosed={(value) => setShowClosed((c) => ({ ...c, account: value }))}
          onEdit={(id) => {
            setError(null);
            setStatus(null);
            setAccountTarget({ mode: "edit", accountId: id });
          }}
          onClose={(id) => void startClose("account", id)}
          onReopen={(id) => reopenEntity("account", id)}
          onDelete={(id, name) => setPendingDelete({ kind: "account", id, name })}
        />
      </TabPanel>

      <TabPanel idPrefix={TABS_ID_PREFIX} id="category" selected={activeTab === "category"}>
        {settingLabelsFailed && activeSettings.length > 0 ? (
          <InlineAlert tone="error">Some category settings couldn&apos;t be loaded.</InlineAlert>
        ) : null}
        <CategoriesTab
          {...common("category")}
          categories={categories}
          uncategorized={uncategorized}
          moduleTab={moduleTab}
          grouping={grouping?.tab === moduleTab ? grouping.value : null}
          groupingLoading={moduleTab !== null && grouping?.tab !== moduleTab && !groupingFailed}
          revealKey={revealKey}
          onOpenPage={onOpenPage}
          onMerge={merge.openMerge}
          onModuleChanged={() => {
            setGroupVersion((n) => n + 1);
            notifyAccountChange();
          }}
          onCategoriesAdded={(message, ids) => {
            setStatus(message);
            void reloadEntities(true);
            setGroupVersion((n) => n + 1);
            if (ids.length > 0) setSelectedIds((current) => ({ ...current, category: ids[0] }));
            setRevealKey((n) => n + 1);
          }}
          activity={activityView("category")}
          activeSettings={activeSettings}
          settingLabels={settingLabels}
          showClosed={showClosed.category}
          onShowClosed={(value) => setShowClosed((c) => ({ ...c, category: value }))}
          showInactive={showInactive}
          onShowInactive={setShowInactive}
          onEdit={startCategoryEdit}
          onClose={(id) => void startClose("category", id)}
          onReopen={(id) => reopenEntity("category", id)}
          onDelete={(id, name) => setPendingDelete({ kind: "category", id, name })}
        />
      </TabPanel>

      <PayeeFormDialog
        open={formDialog === "payee"}
        form={payeeForm}
        setForm={setPayeeForm}
        accounts={accounts}
        categories={categories}
        error={dialogError}
        onSubmit={() => void submitPayeeForm()}
        onClose={() => setFormDialog(null)}
      />

      {accountTarget !== null && (
        <AccountDetailsDialog
          repos={repos}
          target={accountTarget}
          allowedTypes={ACCOUNT_PARENT_TYPES}
          onClose={() => setAccountTarget(null)}
          onSaved={(result) => void handleAccountSaved(result)}
        />
      )}

      <CategoryFormDialog
        open={formDialog === "category"}
        form={categoryForm}
        setForm={setCategoryForm}
        categories={categories}
        moduleTab={moduleTab}
        onOpenPage={onOpenPage}
        activeSettings={activeSettings}
        repos={repos}
        error={dialogError}
        onSubmit={() => void submitCategoryForm()}
        onClose={() => setFormDialog(null)}
        onSettingChanged={() => setSettingVersion((n) => n + 1)}
      />

      {merge.element}

      <MergePayeeDialog
        source={mergeSource}
        payees={payees}
        onMerge={runPayeeMerge}
        onClose={() => setMergeSource(null)}
      />

      {closeTarget !== null && (
        <CloseAccountDialog
          repos={repos}
          account={closeTarget.account}
          noun={closeTarget.kind === "category" ? "category" : "account"}
          onClosed={() => void handleClosed(closeTarget.kind)}
          onCancel={() => setCloseTarget(null)}
          onError={(message) => {
            setCloseTarget(null);
            setError(message);
          }}
        />
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        title={pendingDelete ? `Delete ${KIND_LABEL[pendingDelete.kind]}?` : "Delete?"}
        message={
          pendingDelete
            ? `Delete ${KIND_LABEL[pendingDelete.kind]} "${pendingDelete.name}"? This cannot be undone.`
            : ""
        }
        confirmLabel="Delete"
        tone="danger"
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDelete(null)}
      />
    </section>
  );
}
