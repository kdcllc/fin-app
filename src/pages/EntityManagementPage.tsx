import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Plus } from "lucide-react";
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
  ActionReason,
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  DataTable,
  Dialog,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  PageHeader,
  Select,
  Spinner,
  TabPanel,
  Tabs,
  TextInput,
  Toolbar,
  ToolbarButton,
  type DataTableColumn,
  type TabItem,
  Toast,
  TOAST_LONG_DURATION_MS,
} from "../components";
import { formatPeriodLabel, matchesSearch } from "./entities/entity-search";
import { EntitySearchBox } from "./entities/EntitySearchBox";
import { EntityPeriodControl } from "./entities/EntityPeriodControl";
import { EntityTransactionsPane } from "./entities/EntityTransactionsPane";
import { AccountDetailsDialog, type AccountDetailsTarget } from "./accounts/AccountDetailsDialog";
import { CloseAccountDialog } from "./accounts/CloseAccountDialog";
import { useBookReadOnly } from "../book-access";
import { useAccountChangeSync } from "../account-changes";
import { ModuleSlot } from "../modules/ModuleSlot";
import { INSTALLED_MODULES } from "../modules/installed";
import { categorySettings } from "../modules/registry";
import { useActiveModules } from "../modules/use-active-modules";
import { describeSubtype } from "./accounts/account-utils";

const READ_ONLY_TITLE = "This book is read-only.";
const ACCOUNT_PARENT_TYPES = ["ASSET", "LIABILITY"] as const;

interface EntityManagementPageProps {
  repos: Repositories;
}

/** A list row plus its activity in the selected period (null = no activity). */
type WithActivity<T> = T & { activity: EntityActivity | null };

type ActivityState =
  | { key: string; status: "ready"; summary: EntityActivitySummary }
  | { key: string; status: "error"; message: string };

const ALL_TIME: EntityPeriod = { kind: "all" };

type LoadState = "idle" | "loading";
type EntityKind = "payee" | "account" | "category";

const ENTITY_TABS: TabItem[] = [
  { id: "payee", label: "Payees", pinned: true },
  { id: "account", label: "Accounts", pinned: true },
  { id: "category", label: "Categories", pinned: true },
];

const KIND_PLURAL: Record<EntityKind, string> = {
  payee: "payees",
  account: "accounts",
  category: "categories",
};

const KIND_LABEL: Record<EntityKind, string> = {
  payee: "payee",
  account: "account",
  category: "category",
};

interface PendingDelete {
  kind: EntityKind;
  id: number;
  name: string;
}

const TABS_ID_PREFIX = "entities";

function tableLabel(kind: EntityKind): string {
  return KIND_PLURAL[kind].replace(/^./, (c) => c.toUpperCase());
}

interface PayeeFormState {
  editingId: number | null;
  name: string;
  defaultAccountId: string;
  defaultCategoryId: string;
  notes: string;
}

interface CategoryFormState {
  editingId: number | null;
  name: string;
  parentId: string;
}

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

function parseOptionalId(raw: string): number | null {
  if (raw === "") return null;
  const value = Number.parseInt(raw, 10);
  return Number.isInteger(value) ? value : null;
}

const EMPTY_PAYEE_FORM: PayeeFormState = {
  editingId: null,
  name: "",
  defaultAccountId: "",
  defaultCategoryId: "",
  notes: "",
};

const EMPTY_CATEGORY_FORM: CategoryFormState = {
  editingId: null,
  name: "",
  parentId: "",
};

export function EntityManagementPage({ repos }: EntityManagementPageProps) {
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<EntityKind>("payee");
  const readOnly = useBookReadOnly();
  const { activeIds } = useActiveModules(repos);
  const activeSettings = useMemo(
    () => categorySettings(INSTALLED_MODULES.filter((m) => activeIds.has(m.id))),
    [activeIds],
  );
  // Short text per setting and category id; refreshed after the list or a setting changes.
  const [settingLabels, setSettingLabels] = useState<Map<string, ReadonlyMap<number, string>>>(
    new Map(),
  );
  const [settingLabelsFailed, setSettingLabelsFailed] = useState(false);
  const [settingVersion, setSettingVersion] = useState(0);
  const [formDialog, setFormDialog] = useState<Exclude<EntityKind, "account"> | null>(null);
  const [accountTarget, setAccountTarget] = useState<AccountDetailsTarget | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [closeTarget, setCloseTarget] = useState<{
    kind: EntityKind;
    account: LedgerAccount;
  } | null>(null);
  const [showClosed, setShowClosed] = useState({ account: false, category: false });

  const [payees, setPayees] = useState<Payee[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);

  const [payeeForm, setPayeeForm] = useState<PayeeFormState>(EMPTY_PAYEE_FORM);
  const [categoryForm, setCategoryForm] = useState<CategoryFormState>(EMPTY_CATEGORY_FORM);

  const [queries, setQueries] = useState<Record<EntityKind, string>>({
    payee: "",
    account: "",
    category: "",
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
  const [activityYears, setActivityYears] = useState<number[]>([]);
  const [activityVersion, setActivityVersion] = useState(0);
  const [activity, setActivity] = useState<ActivityState | null>(null);
  const activityKey = `${JSON.stringify(period)}:${activityVersion}`;
  // Anything not settled for the current key (earlier period, in flight) counts as loading.
  const activityNow = activity?.key === activityKey ? activity : null;
  // While a newer request is in flight, keep rendering the last ready result.
  const shownActivity = activityNow ?? (activity?.status === "ready" ? activity : null);
  const activityMaps = useMemo(() => {
    const byId = (list: EntityActivity[]) => new Map(list.map((a) => [a.id, a]));
    return shownActivity?.status === "ready"
      ? {
          payee: byId(shownActivity.summary.payees),
          category: byId(shownActivity.summary.categories),
        }
      : null;
  }, [shownActivity]);
  const sectionRef = useRef<HTMLElement>(null);

  const [mergeSurvivorId, setMergeSurvivorId] = useState<string>("");
  const [mergeSourceId, setMergeSourceId] = useState<string>("");
  const mergeReasonId = useId();
  const mergeReason =
    mergeSurvivorId === "" || mergeSourceId === ""
      ? "Choose the payee to keep and the one to merge into it."
      : mergeSurvivorId === mergeSourceId
        ? "Choose two different payees."
        : null;

  const activePayees = useMemo(() => payees.filter((payee) => !payee.archived), [payees]);
  const categoryNames = useMemo(
    () => new Map(categories.map((category) => [category.id, category.name])),
    [categories],
  );

  /** Period-scoped list: entities with activity first, then (optionally) the rest. */
  function scope<T extends { id: number }>(
    list: T[],
    map: Map<number, EntityActivity> | undefined,
  ): Array<WithActivity<T>> {
    if (!map) return [];
    const active = list.filter((e) => map.has(e.id));
    const rest = showInactive ? list.filter((e) => !map.has(e.id)) : [];
    return [
      ...active.map((e) => ({ ...e, activity: map.get(e.id) ?? null })),
      ...rest.map((e) => ({ ...e, activity: null })),
    ];
  }
  const scopedPayees = useMemo(
    () => scope(payees, activityMaps?.payee),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [payees, activityMaps, showInactive],
  );
  const visibleCategories = useMemo(
    () => (showClosed.category ? categories : categories.filter((category) => !category.archived)),
    [categories, showClosed.category],
  );
  const scopedCategories = useMemo(
    () => scope(visibleCategories, activityMaps?.category),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [visibleCategories, activityMaps, showInactive],
  );
  const filteredPayees = useMemo(
    () => scopedPayees.filter((payee) => matchesSearch(queries.payee, [payee.name])),
    [scopedPayees, queries.payee],
  );
  const filteredAccounts = useMemo(
    () =>
      accounts.filter(
        (account) =>
          (showClosed.account || !account.archived) &&
          matchesSearch(queries.account, [account.name, account.last4]),
      ),
    [accounts, queries.account, showClosed.account],
  );
  const filteredCategories = useMemo(
    () =>
      scopedCategories.filter((category) =>
        matchesSearch(queries.category, [
          category.name,
          category.parent_id === null ? null : categoryNames.get(category.parent_id),
          ...activeSettings.map((s) => settingLabels.get(s.id)?.get(category.id) ?? null),
        ]),
      ),
    [scopedCategories, categoryNames, queries.category, activeSettings, settingLabels],
  );

  /** The selected entity's name, or null when nothing is selected or it no longer exists. */
  function selectedName(kind: EntityKind): string | null {
    const id = selectedIds[kind];
    if (id === null) return null;
    const list: Array<{ id: number; name: string }> =
      kind === "payee" ? payees : kind === "account" ? accounts : categories;
    return list.find((entity) => entity.id === id)?.name ?? null;
  }

  function selectEntity(kind: EntityKind, id: number) {
    setSelectedIds((current) => ({ ...current, [kind]: id }));
  }

  function closePane(kind: EntityKind) {
    // Move focus back to the selected row before the pane unmounts.
    const row = sectionRef.current?.querySelector<HTMLElement>(
      `table[aria-label="${tableLabel(kind)}"] tr[aria-selected="true"]`,
    );
    row?.focus();
    setSelectedIds((current) => ({ ...current, [kind]: null }));
  }

  /** `quiet` reloads for a change made elsewhere: no spinner, and any message stays. */
  async function reloadEntities(quiet = false) {
    if (!quiet) {
      setLoadState("loading");
      setError(null);
    }
    try {
      const [nextPayees, nextAccounts, nextCategories] = await Promise.all([
        repos.payees.list({ includeArchived: true }),
        repos.accounts.list({ includeArchived: true }),
        repos.categories.list({ includeArchived: true }),
      ]);
      setPayees(nextPayees);
      setAccounts(nextAccounts);
      setCategories(nextCategories);
      setActivityVersion((n) => n + 1);
    } catch (e) {
      if (!quiet) setError(toUiErrorMessage(e));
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

  const notifyAccountChange = useAccountChangeSync(() => void reloadEntities(true));

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const [nextPayees, nextAccounts, nextCategories] = await Promise.all([
          repos.payees.list({ includeArchived: true }),
          repos.accounts.list({ includeArchived: true }),
          repos.categories.list({ includeArchived: true }),
        ]);
        if (cancelled) return;

        setPayees(nextPayees);
        setAccounts(nextAccounts);
        setCategories(nextCategories);
      } catch (e) {
        if (!cancelled) setError(toUiErrorMessage(e));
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
      if (payeeForm.editingId === null) {
        await repos.payees.insert({
          name: payeeForm.name,
          default_account_id: parseOptionalId(payeeForm.defaultAccountId),
          default_category_id: parseOptionalId(payeeForm.defaultCategoryId),
          notes: payeeForm.notes.trim() === "" ? null : payeeForm.notes,
        });
        setStatus("Payee created.");
      } else {
        await repos.payees.update(payeeForm.editingId, {
          name: payeeForm.name,
          default_account_id: parseOptionalId(payeeForm.defaultAccountId),
          default_category_id: parseOptionalId(payeeForm.defaultCategoryId),
          notes: payeeForm.notes.trim() === "" ? null : payeeForm.notes,
        });
        setStatus("Payee updated.");
      }
      setPayeeForm(EMPTY_PAYEE_FORM);
    });
    if (ok) setFormDialog(null);
  }

  async function openNewAccount() {
    setError(null);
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
    const ok = await run(async () => {
      if (categoryForm.editingId === null) {
        await repos.categories.insert({
          name: categoryForm.name,
          parent_id: parseOptionalId(categoryForm.parentId),
        });
        setStatus("Category created.");
      } else {
        await repos.categories.update(categoryForm.editingId, {
          name: categoryForm.name,
          parent_id: parseOptionalId(categoryForm.parentId),
        });
        setStatus("Category updated.");
      }
      setCategoryForm(EMPTY_CATEGORY_FORM);
    });
    if (ok) setFormDialog(null);
  }

  async function runPayeeMerge() {
    const survivorId = parseOptionalId(mergeSurvivorId);
    const sourceId = parseOptionalId(mergeSourceId);
    if (survivorId === null || sourceId === null) return;

    await run(async () => {
      const result = await repos.payees.merge(survivorId, sourceId);
      setStatus(
        `Payees merged. Reassigned ${result.reassignedPayments} payment${
          result.reassignedPayments === 1 ? "" : "s"
        } and archived the source payee.`,
      );
      setMergeSourceId("");
    });
  }

  function openNew(kind: Exclude<EntityKind, "account">) {
    setError(null);
    if (kind === "payee") setPayeeForm(EMPTY_PAYEE_FORM);
    else setCategoryForm(EMPTY_CATEGORY_FORM);
    setFormDialog(kind);
  }

  function startPayeeEdit(payee: Payee) {
    setError(null);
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

  function startCategoryEdit(category: Category) {
    setError(null);
    setCategoryForm({
      editingId: category.id,
      name: category.name,
      parentId: category.parent_id === null ? "" : String(category.parent_id),
    });
    setFormDialog("category");
  }

  function archivePayee(id: number) {
    void run(async () => {
      if (!(await repos.payees.archive(id))) throw new Error("Payee not found.");
      setStatus("Payee archived.");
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
    if (ok && target.kind === "account") notifyAccountChange();
  }

  function rowActions(
    kind: EntityKind,
    id: number,
    name: string,
    archived: boolean,
    onEdit: () => void,
    editDisabled = false,
  ) {
    return (
      <div className="entity-row-actions">
        <Button
          size="sm"
          aria-label={`Edit ${name}`}
          onClick={onEdit}
          disabled={editDisabled}
          title={editDisabled ? READ_ONLY_TITLE : undefined}
        >
          Edit
        </Button>
        {kind === "payee" ? (
          !archived && (
            <Button
              size="sm"
              aria-label={`Archive ${name}`}
              onClick={() => archivePayee(id)}
              disabled={editDisabled}
              title={editDisabled ? READ_ONLY_TITLE : undefined}
            >
              Archive
            </Button>
          )
        ) : (
          <Button
            size="sm"
            aria-label={`${archived ? "Reopen" : "Close"} ${name}`}
            onClick={() => (archived ? reopenEntity(kind, id) : void startClose(kind, id))}
            disabled={editDisabled}
            title={editDisabled ? READ_ONLY_TITLE : undefined}
          >
            {archived ? "Reopen" : "Close"}
          </Button>
        )}
        <Button
          size="sm"
          variant="danger"
          aria-label={`Delete ${name}`}
          onClick={() => setPendingDelete({ kind, id, name })}
          disabled={editDisabled}
          title={editDisabled ? READ_ONLY_TITLE : undefined}
        >
          Delete
        </Button>
      </div>
    );
  }

  const statusText = (archived: boolean, closedWord = false) =>
    archived ? (closedWord ? "Closed" : "Archived") : "Active";

  const activityColumns = <T extends { activity: EntityActivity | null }>(): Array<
    DataTableColumn<T>
  > => [
    {
      id: "txCount",
      header: "Transactions",
      width: "sm",
      align: "end",
      cell: (row) =>
        row.activity ? (
          row.activity.txCount
        ) : (
          <span className="entity-no-activity">No activity</span>
        ),
      sortValue: (row) => row.activity?.txCount ?? null,
    },
    {
      id: "total",
      header: "Total",
      width: "md",
      align: "end",
      cell: (row) => (row.activity ? <Money cents={row.activity.totalCents} /> : "-"),
      sortValue: (row) => row.activity?.totalCents ?? null,
    },
  ];

  const payeeColumns: Array<DataTableColumn<WithActivity<Payee>>> = [
    { id: "name", header: "Name", cell: (payee) => payee.name },
    ...activityColumns<WithActivity<Payee>>(),
    { id: "status", header: "Status", width: "sm", cell: (payee) => statusText(payee.archived) },
    {
      id: "actions",
      header: "Actions",
      width: "lg",
      cell: (payee) =>
        rowActions("payee", payee.id, payee.name, payee.archived, () => startPayeeEdit(payee)),
    },
  ];

  const accountColumns: Array<DataTableColumn<Account>> = [
    { id: "name", header: "Name", cell: (account) => account.name },
    {
      id: "subtype",
      header: "Subtype",
      width: "sm",
      cell: (account) => (account.subtype === null ? "Not set" : describeSubtype(account.subtype)),
    },
    { id: "status", header: "Status", width: "sm", cell: (a) => statusText(a.archived, true) },
    {
      id: "actions",
      header: "Actions",
      width: "lg",
      cell: (account) =>
        rowActions(
          "account",
          account.id,
          account.name,
          account.archived,
          () => {
            setError(null);
            setAccountTarget({ mode: "edit", accountId: account.id });
          },
          readOnly,
        ),
    },
  ];

  const categoryColumns: Array<DataTableColumn<WithActivity<Category>>> = [
    { id: "name", header: "Name", cell: (category) => category.name },
    {
      id: "parent",
      header: "Parent",
      cell: (category) =>
        category.parent_id === null ? "-" : (categoryNames.get(category.parent_id) ?? "-"),
    },
    ...activeSettings.map((setting): DataTableColumn<WithActivity<Category>> => ({
      id: `setting-${setting.id}`,
      header: setting.label,
      width: "lg",
      cell: (category) => settingLabels.get(setting.id)?.get(category.id) ?? "",
      sortValue: (category) => settingLabels.get(setting.id)?.get(category.id) ?? null,
    })),
    ...activityColumns<WithActivity<Category>>(),
    { id: "status", header: "Status", width: "sm", cell: (c) => statusText(c.archived, true) },
    {
      id: "actions",
      header: "Actions",
      width: "lg",
      cell: (category) =>
        rowActions("category", category.id, category.name, category.archived, () =>
          startCategoryEdit(category),
        ),
    },
  ];

  function newButton(kind: EntityKind) {
    return (
      <Toolbar aria-label={`${KIND_LABEL[kind]} actions`}>
        <ToolbarButton
          label={`New ${KIND_LABEL[kind]}`}
          icon={<Plus size={16} />}
          variant="primary"
          onClick={() => (kind === "account" ? void openNewAccount() : openNew(kind))}
          disabled={kind === "account" && readOnly}
          title={kind === "account" && readOnly ? READ_ONLY_TITLE : undefined}
        />
      </Toolbar>
    );
  }

  function emptyList(kind: EntityKind) {
    return (
      <EmptyState
        title={`No ${KIND_PLURAL[kind]} yet.`}
        description={`Create your first ${KIND_LABEL[kind]} to get started.`}
        action={
          <Button
            variant="primary"
            onClick={() => (kind === "account" ? void openNewAccount() : openNew(kind))}
            disabled={kind === "account" && readOnly}
            title={kind === "account" && readOnly ? READ_ONLY_TITLE : undefined}
          >
            {`New ${KIND_LABEL[kind]}`}
          </Button>
        }
      />
    );
  }

  const showEmpty = loadState === "idle" && !error;

  function totalEntities(kind: EntityKind): number {
    return kind === "payee" ? payees.length : kind === "category" ? categories.length : 0;
  }

  function noActivity(kind: EntityKind, periodLabel: string) {
    const allTime = period.kind === "all";
    return (
      <EmptyState
        title={
          allTime
            ? `No ${KIND_PLURAL[kind]} with transactions.`
            : `No ${KIND_PLURAL[kind]} with transactions in ${periodLabel}.`
        }
        action={
          allTime ? undefined : (
            <Button onClick={() => changePeriod(ALL_TIME)}>Show all time</Button>
          )
        }
      />
    );
  }

  function searchEmpty(kind: EntityKind) {
    return (
      <EmptyState
        title={`No ${KIND_PLURAL[kind]} match “${queries[kind]}”`}
        action={
          <Button onClick={() => setQueries((q) => ({ ...q, [kind]: "" }))}>Clear search</Button>
        }
      />
    );
  }

  /** Search box + table (+ optional extras) with the transactions pane beside or below it. */
  function entityTab<Row extends { id: number }>(
    kind: EntityKind,
    all: Row[],
    filtered: Row[],
    columns: Array<DataTableColumn<Row>>,
    extra?: ReactNode,
  ) {
    const name = selectedName(kind);
    const selectedId = selectedIds[kind];
    const scoped = kind !== "account";
    const periodLabel = formatPeriodLabel(period);
    const activityLoading = scoped && activityNow === null;
    const showActivitySpinner = activityLoading && loadState === "idle";
    return (
      <div className={`entity-split${name !== null ? " entity-split--open" : ""}`}>
        <div className="entity-tab-stack">
          <Card
            title={scoped ? `${tableLabel(kind)} · ${periodLabel}` : tableLabel(kind)}
            actions={newButton(kind)}
          >
            {kind !== "payee" && (
              <Checkbox
                label={kind === "account" ? "Show closed accounts" : "Show closed categories"}
                checked={showClosed[kind]}
                onChange={(event) => {
                  const { checked } = event.currentTarget;
                  setShowClosed((current) => ({ ...current, [kind]: checked }));
                }}
              />
            )}
            {scoped && (
              <Checkbox
                label="Show entities without activity"
                checked={showInactive}
                onChange={(event) => setShowInactive(event.currentTarget.checked)}
              />
            )}
            {showActivitySpinner && <Spinner label="Loading activity…" />}
            {scoped && activityNow?.status === "error" && (
              <InlineAlert tone="error">{activityNow.message}</InlineAlert>
            )}
            <EntitySearchBox
              noun={KIND_PLURAL[kind]}
              value={queries[kind]}
              onChange={(value) => setQueries((q) => ({ ...q, [kind]: value }))}
              matchCount={filtered.length}
              totalCount={all.length}
            />
            <div aria-busy={activityLoading ? "true" : undefined}>
              <DataTable
                aria-label={tableLabel(kind)}
                columns={columns}
                rows={filtered}
                getRowId={(row) => String(row.id)}
                zebra
                className={
                  kind === "category" && activeSettings.length > 0
                    ? "entity-table--settings"
                    : undefined
                }
                selectedId={selectedId === null ? null : String(selectedId)}
                onSelect={(_id, row) => selectEntity(kind, row.id)}
                emptyState={
                  !showEmpty || activityLoading || (scoped && activityNow?.status === "error")
                    ? undefined
                    : all.length === 0
                      ? scoped && totalEntities(kind) > 0
                        ? noActivity(kind, periodLabel)
                        : emptyList(kind)
                      : queries[kind].trim() !== ""
                        ? searchEmpty(kind)
                        : undefined
                }
              />
            </div>
          </Card>
          {extra}
        </div>
        {name !== null && selectedId !== null && (
          <EntityTransactionsPane
            repos={repos}
            kind={kind}
            id={selectedId}
            name={name}
            period={scoped ? period : ALL_TIME}
            onClose={() => closePane(kind)}
          />
        )}
      </div>
    );
  }
  const dialogError = formDialog !== null && error ? error : null;
  const pageError = formDialog === null ? error : null;

  function formFooter(formId: string, submitLabel: string) {
    return (
      <>
        <Button onClick={() => setFormDialog(null)}>Cancel</Button>
        <Button type="submit" form={formId} variant="primary">
          {submitLabel}
        </Button>
      </>
    );
  }

  return (
    <section
      ref={sectionRef}
      className={`page entity-management-page${
        selectedName(activeTab) !== null ? " entity-management-page--pane" : ""
      }`}
    >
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
      {loadState === "loading" && <Spinner label="Refreshing entities…" />}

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
        {entityTab(
          "payee",
          scopedPayees,
          filteredPayees,
          payeeColumns,
          <Card title="Merge payees">
            <div className="entity-merge">
              <Field label="Survivor">
                <Select
                  value={mergeSurvivorId}
                  onChange={(event) => setMergeSurvivorId(event.currentTarget.value)}
                >
                  <option value="">Select payee</option>
                  {activePayees.map((payee) => (
                    <option key={payee.id} value={payee.id}>
                      {payee.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Source to merge">
                <Select
                  value={mergeSourceId}
                  onChange={(event) => setMergeSourceId(event.currentTarget.value)}
                >
                  <option value="">Select payee</option>
                  {activePayees.map((payee) => (
                    <option key={payee.id} value={payee.id}>
                      {payee.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Button
                variant="primary"
                disabled={
                  mergeSurvivorId === "" ||
                  mergeSourceId === "" ||
                  mergeSurvivorId === mergeSourceId
                }
                aria-describedby={mergeReason !== null ? mergeReasonId : undefined}
                onClick={() => void runPayeeMerge()}
              >
                Merge payees
              </Button>
              <ActionReason id={mergeReasonId}>{mergeReason}</ActionReason>
            </div>
          </Card>,
        )}
      </TabPanel>

      <TabPanel idPrefix={TABS_ID_PREFIX} id="account" selected={activeTab === "account"}>
        {entityTab("account", accounts, filteredAccounts, accountColumns)}
      </TabPanel>

      <TabPanel idPrefix={TABS_ID_PREFIX} id="category" selected={activeTab === "category"}>
        {settingLabelsFailed && activeSettings.length > 0 ? (
          <InlineAlert tone="error">Some category settings couldn&apos;t be loaded.</InlineAlert>
        ) : null}
        {entityTab("category", scopedCategories, filteredCategories, categoryColumns)}
      </TabPanel>

      <Dialog
        open={formDialog === "payee"}
        title={payeeForm.editingId === null ? "New payee" : "Edit payee"}
        onClose={() => setFormDialog(null)}
        footer={formFooter(
          "payee-form",
          payeeForm.editingId === null ? "Create payee" : "Save payee",
        )}
      >
        <form
          id="payee-form"
          className="entity-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submitPayeeForm();
          }}
        >
          {dialogError && <InlineAlert tone="error">{dialogError}</InlineAlert>}
          <Field label="Name">
            <TextInput
              autoComplete="off"
              value={payeeForm.name}
              onChange={(event) => {
                const { value } = event.currentTarget;
                setPayeeForm((current) => ({ ...current, name: value }));
              }}
            />
          </Field>
          <Field label="Default account">
            <Select
              value={payeeForm.defaultAccountId}
              onChange={(event) => {
                const { value } = event.currentTarget;
                setPayeeForm((current) => ({ ...current, defaultAccountId: value }));
              }}
            >
              <option value="">(none)</option>
              {accounts
                .filter(
                  (account) =>
                    !account.archived || String(account.id) === payeeForm.defaultAccountId,
                )
                .map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.name}
                    {account.archived ? " (closed)" : ""}
                  </option>
                ))}
            </Select>
          </Field>
          <Field label="Default category">
            <Select
              value={payeeForm.defaultCategoryId}
              onChange={(event) => {
                const { value } = event.currentTarget;
                setPayeeForm((current) => ({ ...current, defaultCategoryId: value }));
              }}
            >
              <option value="">(none)</option>
              {categories
                .filter(
                  (category) =>
                    !category.archived || String(category.id) === payeeForm.defaultCategoryId,
                )
                .map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.name}
                    {category.archived ? " (closed)" : ""}
                  </option>
                ))}
            </Select>
          </Field>
          <Field label="Notes">
            <TextInput
              autoComplete="off"
              value={payeeForm.notes}
              onChange={(event) => {
                const { value } = event.currentTarget;
                setPayeeForm((current) => ({ ...current, notes: value }));
              }}
            />
          </Field>
        </form>
      </Dialog>

      {accountTarget !== null && (
        <AccountDetailsDialog
          repos={repos}
          target={accountTarget}
          allowedTypes={ACCOUNT_PARENT_TYPES}
          onClose={() => setAccountTarget(null)}
          onSaved={(result) => void handleAccountSaved(result)}
        />
      )}

      <Dialog
        open={formDialog === "category"}
        title={categoryForm.editingId === null ? "New category" : "Edit category"}
        onClose={() => setFormDialog(null)}
        footer={formFooter(
          "category-form",
          categoryForm.editingId === null ? "Create category" : "Save category",
        )}
      >
        <form
          id="category-form"
          className="entity-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submitCategoryForm();
          }}
        >
          {dialogError && <InlineAlert tone="error">{dialogError}</InlineAlert>}
          <Field label="Name">
            <TextInput
              autoComplete="off"
              value={categoryForm.name}
              onChange={(event) => {
                const { value } = event.currentTarget;
                setCategoryForm((current) => ({ ...current, name: value }));
              }}
            />
          </Field>
          <Field label="Parent category">
            <Select
              value={categoryForm.parentId}
              onChange={(event) => {
                const { value } = event.currentTarget;
                setCategoryForm((current) => ({ ...current, parentId: value }));
              }}
            >
              <option value="">(none)</option>
              {categories
                .filter(
                  (category) =>
                    category.id !== categoryForm.editingId &&
                    (!category.archived || String(category.id) === categoryForm.parentId),
                )
                .map((category) => (
                  <option key={category.id} value={category.id}>
                    {category.name}
                    {category.archived ? " (closed)" : ""}
                  </option>
                ))}
            </Select>
          </Field>
        </form>
        {activeSettings.length > 0 ? (
          <div className="entity-category-settings">
            {categoryForm.editingId === null ? (
              <p className="entity-category-settings__note">
                {activeSettings.map((s) => s.label).join(", ")} can be set after the category is
                saved.
              </p>
            ) : (
              activeSettings.map((setting) => (
                <ModuleSlot key={setting.id} modules={INSTALLED_MODULES} slot={setting}>
                  <setting.component
                    repos={repos}
                    accountId={categoryForm.editingId as number}
                    onChanged={() => setSettingVersion((n) => n + 1)}
                  />
                </ModuleSlot>
              ))
            )}
          </div>
        ) : null}
      </Dialog>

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
