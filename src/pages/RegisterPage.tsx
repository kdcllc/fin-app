/**
 * Register page: one account's transactions as a dense ledger grid with a running balance,
 * a toolbar, a footer summary, a GnuCash-style blank entry row, inline edit and split
 * expansion. Data access goes through `repos` and the core barrel only.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowRightLeft,
  Check,
  CheckCheck,
  Copy,
  FileText,
  Pencil,
  SquarePen,
  Plus,
  ListChecks,
  Split,
  Trash2,
  X,
} from "lucide-react";
import {
  StaleTransactionError,
  TransactionNotFoundError,
  assertTransactionUnchanged,
  deleteTransaction,
  reconciledAccountIds,
  reconciledLockMessage,
  formatLocalIsoDate,
  getRegister,
  getRegisterSummary,
  hasOtherReconciledSplits,
  isReconcilable,
  postTransaction,
  setCleared,
  unreconcile,
  updateTransaction,
  type LedgerAccount,
  type Payee,
  type RegisterRow,
  type RegisterSummary,
  type Transaction,
  type Repositories,
} from "../core";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  DateInput,
  Checkbox,
  Field,
  InlineAlert,
  PageHeader,
  Select,
  Spinner,
  StatusBar,
  TextInput,
  Toast,
  Toolbar,
  ToolbarButton,
  Money,
  type ComboboxOption,
  type SortDirection,
  type StatusBarItem,
} from "../components";
import { ModuleSlot } from "../modules/ModuleSlot";
import { BUILT_IN_MODULES } from "../modules/built-in";
import { installedOnly, registerActions, transactionEditors } from "../modules/registry";
import type { ModuleTransactionEditor } from "../modules/types";
import { useInstalledModules } from "../modules/use-installed-modules";
import { useAccountChangeSync } from "../account-changes";
import { useBookReadOnly } from "../book-access";
import { MoveSelectionBar } from "./categories/MoveSelectionBar";
import { useCategoryMove } from "./categories/useCategoryMove";
import { EditTransactionDialog } from "./transactions/EditTransactionDialog";
import { AccountDetailsDialog } from "./accounts/AccountDetailsDialog";
import { AccountStatementsPanel } from "./statement-library/AccountStatementsPanel";
import { isProtected } from "./accounts/account-utils";
import { EntryRow } from "./register/EntryRow";
import { RegisterGrid } from "./register/RegisterGrid";
import {
  draftFromTransaction,
  draftSignature,
  isDraftBlank,
  makeBlankDraft,
  resolveAccount,
  splitTotals,
  toSimpleView,
  toSplitView,
  validateDraft,
  type AccountChoice,
  type Draft,
  type EntryError,
  type SplitDraft,
} from "./register/draft";
import {
  accountPath,
  amountColumns,
  carrySplits,
  firstOfMonth,
  hasCheckColumn,
  registerRowMatches,
  toUiErrorMessage,
} from "./register/helpers";
import { accountOptions } from "./account-options";
import { useShownAgain } from "../use-shown-again";

export interface RegisterPageProps {
  repos: Repositories;
  /** Account to show; without a valid postable account the page shows an account picker. */
  initialAccountId?: number;
  /** Opens the Reconcile page for an account; the Reconcile button is disabled without it. */
  onReconcile?: (accountId: number) => void;
  /** Opens another account's register (Jump to the counterpart account). */
  onOpenRegister?: (accountId: number) => void;
  /** Starts a statement import for the account (from its Statements panel); hidden when absent. */
  onImportStatement?: (accountId: number) => void;
  /** Called whenever unsaved entry (blank-row input or a changed inline edit) appears or clears. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Each new number focuses the find box and selects its text. */
  findRequest?: number;
  /**
   * Each new `seq` shows, selects and focuses that transaction: dates outside it are cleared and
   * the find text too. Refused while an entry is open; a transaction of another account is
   * reported as not found here.
   */
  focusRequest?: { transactionId: number; seq: number };
}

const FINISH_ENTRY_MESSAGE = "Finish or cancel the open entry first.";
const NOT_IN_ACCOUNT_MESSAGE = "That transaction was not found in this account.";

/** An open un-reconcile confirm; stores the account it was opened for (transaction ids are shared across registers). */
interface UnreconcileConfirm {
  transactionId: number;
  accountId: number;
  /** True when a reconciled split in another account keeps the transaction locked. */
  otherLocked: boolean;
}

interface BlankState {
  draft: Draft;
  error: EntryError | null;
}

interface EditState extends BlankState {
  /** Signature of the draft as first opened, to detect unsaved changes. */
  original: string;
  /** The transaction as the edit was opened (reconcile states follow this page's own toggles). */
  snapshot: Transaction;
  /** True while the shown error is the "changed somewhere else" conflict. */
  stale?: boolean;
}

const STALE_MESSAGE = "This transaction was changed somewhere else.";

/** A split with a quantity: such a transaction is never duplicated, whichever module owns it. */
function hasQuantity(tx: Pick<Transaction, "splits">): boolean {
  return tx.splits.some((s) => s.quantity !== undefined && s.quantity !== null);
}

/** The snapshot with this account's splits in `from` states moved to `to` (as the core does). */
function withStates(
  tx: Transaction,
  accountId: number,
  from: string[],
  to: "n" | "c" | "y",
): Transaction {
  return {
    ...tx,
    splits: tx.splits.map((s) =>
      s.account_id === accountId && from.includes(s.reconcile_state)
        ? { ...s, reconcile_state: to }
        : s,
    ),
  };
}

type EntryTarget = "new" | "edit";

/**
 * The text an account shows in a field: its bare name when no other postable account (archived
 * included) has that name, ignoring case and outer spaces, else its full path. Options, shown
 * values and rename-following all use this, so they cannot disagree.
 */
function shownText(account: AccountChoice, all: AccountChoice[]): string {
  const key = account.name.trim().toLowerCase();
  const same = all.filter((c) => c.name.trim().toLowerCase() === key).length;
  return same < 2 ? account.name : account.path;
}

/**
 * A draft keeps its transfer and split accounts as text. When a reload renames or moves an
 * account, this maps text that matched an account before to that same account's path after
 * (the choice follows the account id). Text that matched nothing is left alone.
 */
function followAccountText(
  before: AccountChoice[],
  after: AccountChoice[],
  ownIds: number[],
): (text: string) => string {
  /** What Enter can pick: selectable accounts, plus the transaction's own archived ones. */
  const usable = (choices: AccountChoice[]) =>
    choices.filter((c) => !c.archived || ownIds.includes(c.id));
  return (text) => {
    // The transaction's own accounts win over another account with the same path or name,
    // then selectable ones over archived ones.
    const was =
      resolveAccount(
        text,
        before.filter((c) => ownIds.includes(c.id)),
      ) ??
      resolveAccount(
        text,
        before.filter((c) => !c.archived),
      ) ??
      resolveAccount(text, before);
    if (was === null) return text;
    // Text that still resolves to that account is left exactly as typed.
    if (resolveAccount(text, usable(after))?.id === was.id) return text;
    const now = after.find((c) => c.id === was.id);
    if (now === undefined) return text;
    // Text typed as a path stays a path; a name stays a name while it is unique.
    if (text.trim().toLowerCase() === was.path.toLowerCase()) return now.path;
    return shownText(now, after);
  };
}

/** The draft with its account texts mapped; the same object when nothing changed. */
function remapDraftAccounts(draft: Draft, map: (text: string) => string): Draft {
  const transferText = map(draft.transferText);
  const splits = draft.splits.map((s) => {
    const accountText = map(s.accountText);
    return accountText === s.accountText ? s : { ...s, accountText };
  });
  const splitsSame = splits.every((s, i) => s === draft.splits[i]);
  if (transferText === draft.transferText && splitsSame) return draft;
  return { ...draft, transferText, splits: splitsSame ? draft.splits : splits };
}

/** The same for an edit's first-opened signature, so a clean edit stays clean. */
function remapSignatureAccounts(signature: string, map: (text: string) => string): string {
  const parsed = JSON.parse(signature) as { transferText: string; splits: string[][] };
  parsed.transferText = map(parsed.transferText);
  parsed.splits = parsed.splits.map(([text, ...rest]) => [map(text), ...rest]);
  return JSON.stringify(parsed);
}

export function RegisterPage({
  repos,
  initialAccountId,
  onReconcile,
  onOpenRegister,
  onImportStatement,
  onDirtyChange,
  findRequest,
  focusRequest,
}: RegisterPageProps) {
  const { installedIds } = useInstalledModules(repos);
  const showAllReasonId = useId();
  const newImbalanceId = useId();
  const editImbalanceId = useId();
  const [accounts, setAccounts] = useState<LedgerAccount[]>([]);
  const [payees, setPayees] = useState<Payee[]>([]);
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  const [choice, setChoice] = useState<number | null>(null);
  const [prevInitial, setPrevInitial] = useState(initialAccountId);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  /** The From date this account opened with; dates still equal to it count as untouched. */
  const [defaultFrom, setDefaultFrom] = useState("");
  const [checkSort, setCheckSort] = useState<SortDirection | null>(null);
  const [refresh, setRefresh] = useState(0);
  /** Whether the account has any transaction at all, asked only when the shown range is empty. */
  const [anyTx, setAnyTx] = useState<{ accountId: number; refresh: number; any: boolean } | null>(
    null,
  );
  const [loaded, setLoaded] = useState<{
    accountId: number;
    from: string;
    to: string;
    rows: RegisterRow[];
  } | null>(null);
  const [summaryState, setSummaryState] = useState<{
    accountId: number;
    value: RegisterSummary | null;
    error: string | null;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [selectedTxId, setSelectedTxId] = useState<number | null>(null);

  const [blank, setBlank] = useState<BlankState>(() => ({
    draft: makeBlankDraft(formatLocalIsoDate(new Date())),
    error: null,
  }));
  /** The day the blank row was dated for; an untouched row moves on with the calendar. */
  const [blankDay, setBlankDay] = useState(() => formatLocalIsoDate(new Date()));
  const [edit, setEdit] = useState<EditState | null>(null);
  /** True while focus is in the blank row; decides which row the Split action targets. */
  const [blankActive, setBlankActive] = useState(false);
  const [draftFor, setDraftFor] = useState<number | null>(null);
  const [discardPending, setDiscardPending] = useState<{ run: () => void; dates?: boolean } | null>(
    null,
  );
  /** Changes when a refused date change must drop the text typed in the date fields. */
  const [dateFieldsKey, setDateFieldsKey] = useState(0);
  const [deleteConfirmId, setDeleteConfirmId] = useState<number | null>(null);
  const [unreconcileConfirm, setUnreconcileConfirm] = useState<UnreconcileConfirm | null>(null);
  const [toggleBusy, setToggleBusy] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [statementsOpen, setStatementsOpen] = useState(false);
  /** The transaction open in the standard edit dialog. */
  const [dialogTxId, setDialogTxId] = useState<number | null>(null);
  /** Editors contributed by installed modules; the first that handles a transaction opens it. */
  const editors = useMemo(
    () => transactionEditors(installedOnly(BUILT_IN_MODULES, installedIds)),
    [installedIds],
  );
  const editorFor = (tx: Pick<Transaction, "splits">) => editors.find((e) => e.handles(tx)) ?? null;
  const [moduleEdit, setModuleEdit] = useState<{
    editor: ModuleTransactionEditor;
    transactionId: number;
  } | null>(null);
  /** The selected holding account's commodity scales (Shares, Price, Share balance columns). */
  const [holdingScales, setHoldingScales] = useState<{
    accountId: number;
    quantityScale: number;
    priceScale: number;
  } | null>(null);
  const dialogRowRef = useRef<number | null>(null);
  /** Open dialogs per register action id; any open one counts in `dialogOpen`. */
  const [openActions, setOpenActions] = useState<Record<string, boolean>>({});
  const toggleInFlight = useRef(false);
  const saveInFlight = useRef(false);
  /** Keeps a not-found alert visible through the reload it triggers. */
  const keepErrorOnReload = useRef(false);
  /** True while the shown error came from a failed register load. */
  const loadFailed = useRef(false);
  const mounted = useRef(true);
  /** Set after an un-reconcile rebuilds the edit; moves focus to its now-enabled date. */
  const focusEditDate = useRef(false);
  const selectedIdRef = useRef<number | null>(null);
  const blankDateRef = useRef<HTMLInputElement>(null);
  const fromRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLElement>(null);
  /** Find text of this register tab; never saved, cleared when the account changes. */
  const [findText, setFindText] = useState("");
  const findRef = useRef<HTMLInputElement>(null);
  /** A transaction to focus once its row is shown (a focus request waiting on a reload). */
  const pendingFocusRef = useRef<number | null>(null);
  const notifyAccountChange = useAccountChangeSync(() => {
    // A warning already on screen survives the reload another page caused.
    if (selectedIdRef.current !== null) keepErrorOnReload.current = true;
    setRefresh((n) => n + 1);
  });

  if (prevInitial !== initialAccountId) {
    setPrevInitial(initialAccountId);
    setChoice(null);
    setSelectedTxId(null);
    setDeleteConfirmId(null);
    setUnreconcileConfirm(null);
    setOpenActions({});
    setDetailsOpen(false);
  }

  const today = formatLocalIsoDate(new Date());

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [nextAccounts, nextPayees] = await Promise.all([
          repos.ledger.listAccounts(),
          repos.payees.list({ includeArchived: true }),
        ]);
        if (cancelled) return;
        setAccounts(nextAccounts);
        setPayees(nextPayees);
      } catch (e) {
        if (!cancelled) {
          loadFailed.current = true;
          setError(toUiErrorMessage(e));
        }
      } finally {
        if (!cancelled) setAccountsLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, refresh]);

  const accountsById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const payeesById = useMemo(() => new Map(payees.map((p) => [p.id, p])), [payees]);
  const postable = useMemo(() => accounts.filter((a) => !a.placeholder), [accounts]);

  const [showClosed, setShowClosed] = useState(false);

  const initialAccount = useMemo(() => {
    const account = initialAccountId === undefined ? undefined : accountsById.get(initialAccountId);
    return account !== undefined && !account.placeholder ? account : null;
  }, [initialAccountId, accountsById]);
  const pickerMode = initialAccount === null;
  const selectedAccount = useMemo(() => {
    if (initialAccount !== null) return initialAccount;
    const picked = choice === null ? undefined : accountsById.get(choice);
    return picked !== undefined && !picked.placeholder ? picked : null;
  }, [initialAccount, choice, accountsById]);
  const selectedId = selectedAccount?.id ?? null;
  const holdingCommodityId = selectedAccount?.commodity_id ?? null;
  const isHolding = holdingCommodityId !== null;
  useEffect(() => {
    if (selectedId === null || holdingCommodityId === null) return;
    let cancelled = false;
    void repos.commodities
      .get(holdingCommodityId)
      .then((c) => {
        if (!cancelled && c !== null)
          setHoldingScales({
            accountId: selectedId,
            quantityScale: c.quantity_scale,
            priceScale: c.price_scale,
          });
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(toUiErrorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos, selectedId, holdingCommodityId]);
  const holdingColumns =
    isHolding && holdingScales !== null && holdingScales.accountId === selectedId
      ? { quantityScale: holdingScales.quantityScale, priceScale: holdingScales.priceScale }
      : null;
  /** Closed accounts are listed only on request, or while one is the selected account. */
  const pickerAccounts = useMemo(
    () => postable.filter((a) => !a.archived || showClosed || a.id === selectedId),
    [postable, showClosed, selectedId],
  );

  // An untouched entry row follows the calendar, so a day change never makes it look unsaved.
  if (
    blankDay !== today &&
    (isDraftBlank(blank.draft, blankDay) || isDraftBlank(blank.draft, today))
  ) {
    setBlankDay(today);
    setBlank({ draft: makeBlankDraft(today), error: null });
  }

  // A different register starts with a fresh entry row and no edit or open confirm.
  if (draftFor !== selectedId) {
    setDraftFor(selectedId);
    setBlank({ draft: makeBlankDraft(today), error: null });
    setEdit(null);
    setBlankActive(false);
    setDiscardPending(null);
    // Every account opens on the current month; the Check # sort belongs to one register.
    setFrom(firstOfMonth(today));
    setDefaultFrom(firstOfMonth(today));
    setTo("");
    setCheckSort(null);
    setFindText("");
  }

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (selectedId === null) return; // no register table is shown without an account
    let cancelled = false;
    (async () => {
      try {
        const next = await getRegister(repos.ledger, selectedId, {
          ...(from !== "" ? { from } : {}),
          ...(to !== "" ? { to } : {}),
        });
        if (cancelled) return;
        setLoaded({ accountId: selectedId, from, to, rows: next });
        // A "could not load" error ends with a successful load; other messages may stay.
        if (keepErrorOnReload.current && !loadFailed.current) keepErrorOnReload.current = false;
        else {
          keepErrorOnReload.current = false;
          setError(null);
        }
        loadFailed.current = false;
      } catch (e) {
        if (!cancelled) {
          loadFailed.current = true;
          setError(toUiErrorMessage(e));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, selectedId, from, to, refresh]);

  useEffect(() => {
    if (selectedId === null) return;
    let cancelled = false;
    (async () => {
      try {
        const value = await getRegisterSummary(repos.ledger, selectedId, today);
        if (!cancelled) setSummaryState({ accountId: selectedId, value, error: null });
      } catch (e) {
        if (!cancelled) {
          setSummaryState({ accountId: selectedId, value: null, error: toUiErrorMessage(e) });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, selectedId, today, refresh]);

  const rows = loaded !== null && loaded.accountId === selectedId ? loaded.rows : null;
  const rangeSet = from !== "" || to !== "";
  /** False while rows for a changed date range are still loading. */
  const rowsSettled = loaded !== null && loaded.from === from && loaded.to === to;
  const rangeEmpty = rows !== null && rowsSettled && rows.length === 0 && rangeSet;
  useEffect(() => {
    if (selectedId === null || !rangeEmpty) return;
    let cancelled = false;
    (async () => {
      try {
        const all = await getRegister(repos.ledger, selectedId);
        if (!cancelled) setAnyTx({ accountId: selectedId, refresh, any: all.length > 0 });
      } catch {
        // The register load shows its own error; no empty text shows after a failed check.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, selectedId, rangeEmpty, refresh]);
  /** `null` until the account-wide check for an empty range has answered. */
  const hasOtherDates: boolean | null = !rangeEmpty
    ? false
    : anyTx !== null && anyTx.accountId === selectedId && anyTx.refresh === refresh
      ? anyTx.any
      : null;
  const findActive = findText.trim() !== "";
  const editingTxId = edit?.draft.transactionId ?? null;
  /** The rows the find text leaves; the row being edited inline always stays. */
  const shownRows = useMemo(
    () =>
      rows === null || !findActive
        ? rows
        : rows.filter(
            (row) =>
              row.transaction_id === editingTxId ||
              registerRowMatches(row, findText, payeesById, accountsById),
          ),
    [rows, findActive, findText, editingTxId, payeesById, accountsById],
  );
  const selectedRow = shownRows?.find((row) => row.transaction_id === selectedTxId) ?? null;
  const summary =
    summaryState !== null && summaryState.accountId === selectedId ? summaryState : null;

  // Select mode (off by default): a checkbox per row and the move bar. Selection belongs to the
  // account and to rows still shown.
  const bookReadOnly = useBookReadOnly();
  const [selectMode, setSelectMode] = useState(false);
  const [checkedState, setCheckedState] = useState<{ accountId: number | null; ids: Set<number> }>({
    accountId: null,
    ids: new Set(),
  });
  const checkedIds = useMemo(() => {
    if (checkedState.accountId !== selectedId || shownRows === null) return new Set<number>();
    return new Set(shownRows.map((r) => r.transaction_id).filter((id) => checkedState.ids.has(id)));
  }, [checkedState, selectedId, shownRows]);
  // Ticks of another account or of rows no longer shown are dropped, so they never come back.
  if (checkedIds.size !== checkedState.ids.size) {
    setCheckedState({ accountId: selectedId, ids: checkedIds });
  }
  const categoryMove = useCategoryMove({
    repos,
    onChanged: () => {
      setCheckedState({ accountId: selectedId, ids: new Set() });
      setRefresh((n) => n + 1);
      notifyAccountChange();
    },
  });

  /** The inline edit; an outside delete or move never takes it off the screen. */
  const activeEdit = edit !== null && rows !== null ? edit : null;
  useEffect(() => {
    if (!focusEditDate.current || activeEdit === null) return;
    // Still locked (another account's split stays reconciled): no date focus, and none later.
    focusEditDate.current = false;
    if (activeEdit.draft.reconciled) return;
    rootRef.current
      ?.querySelector<HTMLElement>(`tr[data-entry-row="edit"] input[aria-label="Edit date"]`)
      ?.focus();
  }, [activeEdit]);
  const editDirty = activeEdit !== null && draftSignature(activeEdit.draft) !== activeEdit.original;
  const blankDirty = !isDraftBlank(blank.draft, today) && !isDraftBlank(blank.draft, blankDay);
  const pageDirty = editDirty || blankDirty;

  // Untouched default dates follow the month when the register is shown or focused again.
  const rollRef = useRef<() => void>(() => {});
  useEffect(() => {
    rollRef.current = () => {
      if (selectedId === null || activeEdit !== null || pageDirty) return;
      const now = firstOfMonth(formatLocalIsoDate(new Date()));
      if (now <= defaultFrom || from !== defaultFrom || to !== "") return;
      setFrom(now);
      setDefaultFrom(now);
    };
  });
  useShownAgain(rootRef, () => rollRef.current());
  useEffect(() => {
    const roll = () => rollRef.current();
    const shown = () => {
      if (document.visibilityState !== "hidden") roll();
    };
    window.addEventListener("focus", roll);
    document.addEventListener("visibilitychange", shown);
    return () => {
      window.removeEventListener("focus", roll);
      document.removeEventListener("visibilitychange", shown);
    };
  }, []);

  const onDirtyChangeRef = useRef(onDirtyChange);
  const reportedDirtyRef = useRef(false);
  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  });
  useEffect(() => {
    if (reportedDirtyRef.current === pageDirty) return;
    reportedDirtyRef.current = pageDirty;
    onDirtyChangeRef.current?.(pageDirty);
  }, [pageDirty]);
  useEffect(
    () => () => {
      if (reportedDirtyRef.current) {
        reportedDirtyRef.current = false;
        onDirtyChangeRef.current?.(false);
      }
    },
    [],
  );

  const showCheck = selectedAccount !== null && hasCheckColumn(selectedAccount);
  const columns = useMemo(
    () => amountColumns(selectedAccount?.type ?? "ASSET", selectedAccount?.subtype ?? null),
    [selectedAccount],
  );
  const choices = useMemo<AccountChoice[]>(
    () =>
      postable.map((a) => ({
        id: a.id,
        path: accountPath(a, accountsById),
        name: a.name,
        archived: a.archived,
      })),
    [postable, accountsById],
  );
  // New choices (a reload after a rename or move): drafts follow their accounts by id.
  const [prevChoices, setPrevChoices] = useState(choices);
  if (prevChoices !== choices) {
    setPrevChoices(choices);
    setBlank((current) => {
      const map = followAccountText(prevChoices, choices, current.draft.allowIds);
      const draft = remapDraftAccounts(current.draft, map);
      return draft === current.draft ? current : { ...current, draft };
    });
    setEdit((current) => {
      if (current === null) return current;
      const map = followAccountText(prevChoices, choices, current.draft.allowIds);
      const draft = remapDraftAccounts(current.draft, map);
      const original = remapSignatureAccounts(current.original, map);
      if (draft === current.draft && original === current.original) return current;
      return { ...current, draft, original };
    });
  }
  // Name first; two usable accounts with one name show their full paths instead.
  const splitOptions = useMemo<ComboboxOption[]>(() => {
    const byId = new Map(choices.map((c) => [c.id, c]));
    return accountOptions(accounts).map((o) => {
      const choice = byId.get(o.id);
      return choice === undefined ? o : { ...o, label: shownText(choice, choices) };
    });
  }, [accounts, choices]);
  const transferOptions = useMemo(
    () => splitOptions.filter((o) => o.id !== selectedId),
    [splitOptions, selectedId],
  );
  /** The text shown for an account in a field. */
  const displayName = useMemo(() => {
    const byId = new Map(choices.map((c) => [c.id, c]));
    return (account: LedgerAccount) => {
      const choice = byId.get(account.id);
      return choice === undefined ? account.name : shownText(choice, choices);
    };
  }, [choices]);
  /** The full path an account text stands for, for the field's title. */
  const pathOfText = useMemo(
    () => (text: string) =>
      (
        resolveAccount(text, choices) ??
        resolveAccount(
          text,
          choices.filter((c) => !c.archived),
        )
      )?.path,
    [choices],
  );
  const payeeOptions = useMemo(
    () => payees.filter((p) => !p.archived).map((p) => ({ id: p.id, label: p.name })),
    [payees],
  );

  const summaryItems: StatusBarItem[] | null =
    summary?.value == null
      ? null
      : [
          { id: "present", label: "Present", value: <Money cents={summary.value.present_cents} /> },
          { id: "future", label: "Future", value: <Money cents={summary.value.future_cents} /> },
          { id: "cleared", label: "Cleared", value: <Money cents={summary.value.cleared_cents} /> },
          {
            id: "reconciled",
            label: "Reconciled",
            value: <Money cents={summary.value.reconciled_cents} />,
          },
          {
            id: "projected-minimum",
            label: "Projected Minimum",
            value: <Money cents={summary.value.projected_minimum_cents} />,
          },
        ];

  function accountLabel(account: LedgerAccount): string {
    return `${accountPath(account, accountsById)}${account.archived ? " (closed)" : ""}`;
  }

  function labelOf(accountId: number): string {
    const account = accountsById.get(accountId);
    return account === undefined ? String(accountId) : displayName(account);
  }

  /** Changes the shown dates; an edit with unsaved changes goes through the discard confirm. */
  function changeDates(apply: () => void) {
    if (activeEdit !== null && editDirty) {
      setDiscardPending({
        dates: true,
        run: () => {
          setEdit(null);
          apply();
        },
      });
    } else {
      // The edited row may fall outside the new dates; it is closed with them, as before.
      setEdit(null);
      apply();
    }
  }

  function showAllDates() {
    // Focus moves first, so the button disabling itself or leaving the page never drops it.
    fromRef.current?.focus();
    changeDates(() => {
      setFrom("");
      setTo("");
    });
  }

  function clearMessages() {
    setError(null);
    setStatus(null);
  }

  function focusBlank() {
    setBlankActive(true);
    blankDateRef.current?.focus();
    blankDateRef.current?.scrollIntoView?.({ block: "nearest" });
  }

  function focusRow(transactionId: number) {
    requestAnimationFrame(() => {
      const row = rootRef.current?.querySelector<HTMLElement>(
        `tr[data-transaction-id="${transactionId}"][tabindex]`,
      );
      row?.focus();
      row?.scrollIntoView?.({ block: "nearest" });
    });
  }

  function clearFind() {
    setFindText("");
  }

  // ---- find and focus requests ------------------------------------------------------------

  const handledFindRef = useRef<number | undefined>(undefined);
  const findBoxShown = accountsLoaded && selectedAccount !== null;
  useEffect(() => {
    if (findRequest === undefined || findRequest === handledFindRef.current) return;
    const input = findRef.current;
    if (input === null) return; // waits until the register (and its find box) is shown
    handledFindRef.current = findRequest;
    input.focus();
    input.select();
  }, [findRequest, findBoxShown]);

  const handledFocusSeqRef = useRef<number | undefined>(undefined);
  /** Shows, selects and focuses one transaction of this account (a focus request). */
  async function showTransaction(transactionId: number, seq: number) {
    if (activeEdit !== null || blankDirty) {
      setStatus(FINISH_ENTRY_MESSAGE);
      return;
    }
    const accountId = selectedId;
    if (accountId === null) return;
    let date: string | null =
      rows?.find((row) => row.transaction_id === transactionId)?.date ?? null;
    if (date === null) {
      try {
        const tx = await repos.ledger.getTransaction(transactionId);
        date = tx !== null && tx.splits.some((sp) => sp.account_id === accountId) ? tx.date : null;
      } catch (e) {
        if (mounted.current && handledFocusSeqRef.current === seq) setError(toUiErrorMessage(e));
        return;
      }
      // A newer request, another account or a closed page makes this answer stale.
      if (!mounted.current || handledFocusSeqRef.current !== seq) return;
      if (selectedIdRef.current !== accountId) return;
      if (date === null) {
        setSelectedTxId(null);
        setStatus(NOT_IN_ACCOUNT_MESSAGE);
        return;
      }
    }
    if ((from !== "" && date < from) || (to !== "" && date > to)) {
      setFrom("");
      setTo("");
    }
    setFindText("");
    setBlankActive(false);
    setSelectedTxId(transactionId);
    pendingFocusRef.current = transactionId;
  }

  const showTransactionRef = useRef(showTransaction);
  useEffect(() => {
    showTransactionRef.current = showTransaction;
  });
  const focusReady = rows !== null && rowsSettled;
  const focusSeq = focusRequest?.seq;
  const focusTxId = focusRequest?.transactionId;
  useEffect(() => {
    if (focusSeq === undefined || focusTxId === undefined) return;
    if (focusSeq === handledFocusSeqRef.current || !focusReady) return;
    handledFocusSeqRef.current = focusSeq;
    void showTransactionRef.current(focusTxId, focusSeq);
  }, [focusSeq, focusTxId, focusReady]);
  // Focus waits until the requested row is on screen (after a date reload or the find clears).
  useEffect(() => {
    const id = pendingFocusRef.current;
    if (id === null || shownRows === null || !shownRows.some((r) => r.transaction_id === id))
      return;
    pendingFocusRef.current = null;
    focusRow(id);
  });

  // After the dialog is gone: closing it first returns focus to the toolbar button.
  useEffect(() => {
    if (dialogTxId !== null || dialogRowRef.current === null) return;
    focusRow(dialogRowRef.current);
    dialogRowRef.current = null;
  }, [dialogTxId]);

  // ---- draft updates -------------------------------------------------------------------

  function updateDraft(target: EntryTarget, change: (draft: Draft) => Draft) {
    if (target === "new") setBlank((s) => ({ draft: change(s.draft), error: null }));
    else
      setEdit((s) =>
        s === null ? s : { ...s, draft: change(s.draft), error: null, stale: false },
      );
  }

  function setEntryError(target: EntryTarget, entryError: EntryError | null, stale = false) {
    if (target === "new") setBlank((s) => ({ ...s, error: entryError }));
    else setEdit((s) => (s === null ? s : { ...s, error: entryError, stale }));
  }

  function patchSplit(target: EntryTarget, key: number, patch: Partial<SplitDraft>) {
    updateDraft(target, (d) => ({
      ...d,
      splits: d.splits.map((s) => (s.key === key ? { ...s, ...patch } : s)),
    }));
  }

  function removeSplit(target: EntryTarget, key: number) {
    updateDraft(target, (d) =>
      d.splits.length <= 2 ? d : { ...d, splits: d.splits.filter((s) => s.key !== key) },
    );
  }

  function resetBlank() {
    setBlank({ draft: makeBlankDraft(today), error: null });
  }

  function buildDraft(row: RegisterRow, options: { asNew?: boolean; forceSplit?: boolean }) {
    const tx = row.transaction;
    const base = draftFromTransaction(tx, selectedId ?? 0, labelOf, { ...options, today });
    const payee = tx.payee_id === null ? undefined : payeesById.get(tx.payee_id);
    return { ...base, payeeText: payee?.name ?? "" };
  }

  // ---- edit flow -----------------------------------------------------------------------

  /** Runs `action` now, or after a "Discard changes?" confirm when the inline edit is dirty. */
  function guarded(action: () => void) {
    if (activeEdit !== null && editDirty) setDiscardPending({ run: action });
    else action();
  }

  function requestSelect(transactionId: number) {
    setBlankActive(false);
    if (activeEdit !== null && activeEdit.draft.transactionId === transactionId) {
      setSelectedTxId(transactionId);
      return;
    }
    guarded(() => {
      setEdit(null);
      setSelectedTxId(transactionId);
    });
  }

  function beginEdit(row: RegisterRow, split: boolean) {
    clearMessages();
    setDeleteConfirmId(null);
    const draft = buildDraft(row, { forceSplit: split });
    setEdit({
      draft,
      original: draftSignature(draft),
      error: null,
      snapshot: { ...row.transaction },
    });
  }

  /** Rebuilds the open edit from the stored transaction after a conflict. */
  async function reloadEdit(transactionId: number) {
    try {
      const [fresh, freshPayees] = await Promise.all([
        repos.ledger.getTransaction(transactionId),
        repos.payees.list({ includeArchived: true }),
      ]);
      if (!mounted.current) return;
      setPayees(freshPayees);
      if (fresh === null) {
        setEdit((s) =>
          s === null
            ? s
            : {
                ...s,
                error: { field: null, message: "That transaction no longer exists." },
                stale: false,
              },
        );
      } else {
        const base = draftFromTransaction(fresh, selectedId ?? 0, labelOf, {
          forceSplit: edit?.draft.splitView ?? false,
          today,
        });
        const freshPayee = freshPayees.find((p) => p.id === fresh.payee_id);
        const draft = { ...base, payeeText: freshPayee?.name ?? "" };
        setEdit({ draft, original: draftSignature(draft), error: null, snapshot: fresh });
      }
    } catch (e) {
      if (mounted.current) setError(toUiErrorMessage(e));
    } finally {
      // The rows reload whether or not the stored transaction could be read again.
      if (mounted.current) setRefresh((n) => n + 1);
    }
  }

  function requestEdit(row: RegisterRow, split = false) {
    const editor = editorFor(row.transaction);
    if (editor !== null) {
      // The generic editor refuses a module's transactions; the module's dialog edits them.
      guarded(() => {
        setEdit(null);
        setSelectedTxId(row.transaction_id);
        setBlankActive(false);
        setModuleEdit({ editor, transactionId: row.transaction_id });
      });
      return;
    }
    if (activeEdit !== null && activeEdit.draft.transactionId === row.transaction_id) {
      if (split && !activeEdit.draft.splitView) toggleSplit();
      return;
    }
    guarded(() => {
      setEdit(null);
      setSelectedTxId(row.transaction_id);
      setBlankActive(false);
      // A reconciled row opens the normal inline editor; the draft locks date, amounts and
      // reconciled accounts (EntryRow "reconciled mode").
      beginEdit(row, split);
    });
  }

  function duplicateIntoBlank(row: RegisterRow) {
    if (hasQuantity(row.transaction)) return;
    clearMessages();
    setDeleteConfirmId(null);
    setBlank({ draft: buildDraft(row, { asNew: true }), error: null });
    focusBlank();
  }

  function requestCancel() {
    if (activeEdit !== null) {
      guarded(() => {
        setEdit(null);
      });
    } else resetBlank();
  }

  function toggleSplit() {
    const target: EntryTarget | "selected" =
      activeEdit !== null ? "edit" : blankActive || selectedRow === null ? "new" : "selected";
    if (target === "selected") {
      if (selectedRow !== null) requestEdit(selectedRow, true);
      return;
    }
    const draft = target === "edit" && activeEdit !== null ? activeEdit.draft : blank.draft;
    if (!draft.splitView) {
      updateDraft(target, (d) => toSplitView(d, selectedId === null ? "" : labelOf(selectedId)));
      return;
    }
    const simple = toSimpleView(draft, selectedId ?? 0, choices);
    if (typeof simple === "string") setEntryError(target, { field: null, message: simple });
    else updateDraft(target, () => simple);
  }

  async function resolvePayeeId(text: string): Promise<number | null> {
    if (text === "") return null;
    const wanted = text.toLowerCase();
    const matches = payees.filter((p) => p.name.trim().toLowerCase() === wanted);
    const found = matches.find((p) => !p.archived) ?? matches[0];
    if (found !== undefined) return found.id;
    const created = await repos.payees.insert({ name: text });
    setPayees((list) => [...list, created]);
    return created.id;
  }

  async function save(target: EntryTarget) {
    if (selectedId === null || saveInFlight.current) return;
    const state = target === "new" ? blank : activeEdit;
    if (state === null) return;
    const result = validateDraft(state.draft, {
      currentId: selectedId,
      choices,
      firstColumn: columns.first,
      secondColumn: columns.second,
      checkColumn: showCheck,
      uncategorizedId: accounts.find((a) => a.system_role === "uncategorized")?.id ?? null,
    });
    if (!result.ok) {
      setEntryError(target, {
        field: result.field,
        splitKey: result.splitKey,
        message: result.message,
      });
      return;
    }
    saveInFlight.current = true;
    clearMessages();
    let wroteTransaction = false;
    try {
      const expected = target === "edit" && activeEdit !== null ? activeEdit.snapshot : undefined;
      // Check the snapshot before a first-time payee is created.
      if (expected !== undefined && state.draft.transactionId !== null) {
        await assertTransactionUnchanged(repos.ledger, state.draft.transactionId, expected);
      }
      const payee_id = await resolvePayeeId(result.payeeText);
      const input = {
        date: result.date,
        payee_id,
        memo: result.memo,
        ...(result.checkNumber !== undefined ? { check_number: result.checkNumber } : {}),
        splits: result.splits,
      };
      const outside = (from !== "" && result.date < from) || (to !== "" && result.date > to);
      const outsideNote = outside ? " It is outside the shown dates." : "";
      const transactionId = state.draft.transactionId;
      if (transactionId === null) {
        await postTransaction(repos.ledger, input);
        wroteTransaction = true;
        notifyAccountChange();
      } else {
        const stored = await updateTransaction(repos.ledger, transactionId, input, { expected });
        if (stored === null) {
          setEntryError(target, { field: null, message: "That transaction no longer exists." });
          return;
        }
        wroteTransaction = true;
        notifyAccountChange();
      }
      if (!mounted.current) return;
      if (transactionId === null) {
        resetBlank();
        setStatus(`Transaction added.${outsideNote}`);
        focusBlank();
      } else {
        setEdit(null);
        setStatus(`Transaction updated.${outsideNote}`);
        focusRow(transactionId);
      }
      setRefresh((n) => n + 1);
    } catch (e) {
      if (mounted.current && !wroteTransaction) {
        if (e instanceof StaleTransactionError) {
          setEntryError(target, { field: null, message: STALE_MESSAGE }, true);
        } else {
          setEntryError(target, { field: null, message: toUiErrorMessage(e) });
        }
      }
    } finally {
      saveInFlight.current = false;
    }
  }

  function onEntryKeyDown(target: EntryTarget, event: KeyboardEvent<HTMLTableRowElement>) {
    if (event.key === "Enter") {
      if ((event.target as HTMLElement).closest("button")) return;
      event.preventDefault();
      void save(target);
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (target === "new") resetBlank();
      else if (activeEdit !== null) {
        const id = activeEdit.draft.transactionId;
        setEdit(null);
        if (id !== null) focusRow(id);
      }
    }
  }

  // ---- delete / reconcile --------------------------------------------------------------

  async function handleConfirmDelete(transactionId: number) {
    clearMessages();
    const shown = rows?.find((r) => r.transaction_id === transactionId)?.transaction;
    const opened = edit?.draft.transactionId === transactionId ? edit.snapshot : shown;
    const expected = opened === undefined ? undefined : { ...opened };
    try {
      const editor =
        opened !== undefined
          ? editorFor(opened)
          : isHolding
            ? (editors.find((e) => e.handlesHolding === true) ?? null)
            : null;
      if (editor !== null) await editor.remove(repos, transactionId, { expected });
      else await deleteTransaction(repos.ledger, transactionId, { expected });
      notifyAccountChange();
      if (!mounted.current) return;
      setDeleteConfirmId(null);
      setEdit((s) => (s !== null && s.draft.transactionId === transactionId ? null : s));
      setStatus("Transaction deleted.");
      setRefresh((n) => n + 1);
    } catch (e) {
      if (!mounted.current) return;
      setDeleteConfirmId(null);
      if (e instanceof StaleTransactionError) {
        setError(STALE_MESSAGE);
        keepErrorOnReload.current = true;
        setRefresh((n) => n + 1);
      } else {
        setError(toUiErrorMessage(e));
      }
    }
  }

  /** Keeps the open edit's snapshot in step with this page's own reconcile-state writes. */
  function patchSnapshot(
    transactionId: number,
    accountId: number,
    from: string[],
    to: "n" | "c" | "y",
  ) {
    setEdit((current) =>
      current !== null && current.draft.transactionId === transactionId
        ? { ...current, snapshot: withStates(current.snapshot, accountId, from, to) }
        : current,
    );
  }

  async function handleReconcileClick(row: RegisterRow) {
    if (selectedId === null || toggleInFlight.current) return;
    toggleInFlight.current = true;
    setToggleBusy(true);
    clearMessages();
    const startedFor = selectedId;
    try {
      if (row.reconcile_state === "y") {
        const otherLocked = await hasOtherReconciledSplits(
          repos.ledger,
          startedFor,
          row.transaction_id,
        );
        if (!mounted.current || selectedIdRef.current !== startedFor) return;
        setUnreconcileConfirm({
          transactionId: row.transaction_id,
          accountId: startedFor,
          otherLocked,
        });
        return;
      }
      const toCleared = row.reconcile_state === "n";
      await setCleared(repos.ledger, startedFor, row.transaction_id, toCleared);
      notifyAccountChange();
      if (!mounted.current) return;
      patchSnapshot(row.transaction_id, startedFor, ["n", "c"], toCleared ? "c" : "n");
      setRefresh((n) => n + 1);
    } catch (e) {
      if (!mounted.current) return;
      setError(toUiErrorMessage(e));
      if (e instanceof TransactionNotFoundError) {
        keepErrorOnReload.current = true;
        setRefresh((n) => n + 1);
      }
    } finally {
      toggleInFlight.current = false;
      if (mounted.current) setToggleBusy(false);
    }
  }

  async function handleConfirmUnreconcile(confirm: UnreconcileConfirm) {
    if (selectedId === null || toggleInFlight.current) return;
    if (confirm.accountId !== selectedId) {
      setUnreconcileConfirm(null);
      return;
    }
    toggleInFlight.current = true;
    setToggleBusy(true);
    clearMessages();
    let unreconciled = false;
    try {
      const changed = await unreconcile(repos.ledger, selectedId, confirm.transactionId);
      unreconciled = true;
      notifyAccountChange();
      if (!mounted.current) return;
      patchSnapshot(confirm.transactionId, confirm.accountId, ["y"], "c");
      setUnreconcileConfirm(null);
      // The open edit was built as reconciled (locked): rebuild it from the reloaded transaction
      // (fresh amounts, date and states, now unlocked) and carry the typed payee, memo and
      // unlocked account texts over so nothing typed is lost. Focus moves to the date.
      const fresh = await repos.ledger.getTransaction(confirm.transactionId);
      if (!mounted.current) return;
      setEdit((current) => {
        if (current === null || current.draft.transactionId !== confirm.transactionId)
          return current;
        if (fresh === null) return null;
        const base = draftFromTransaction(fresh, confirm.accountId, labelOf, {
          forceSplit: current.draft.splitView,
          today,
        });
        const typed = current.draft;
        const draft: Draft = {
          ...base,
          payeeText: typed.payeeText,
          memo: typed.memo,
          checkNumber: typed.checkNumber,
          transferText:
            base.splitView || (base.reconciled && base.otherState === "y")
              ? base.transferText
              : typed.transferText,
          splits: carrySplits(typed.splits, current.snapshot, fresh, base.splits),
          ghostKey: typed.ghostKey,
        };
        focusEditDate.current = !draft.reconciled;
        return { ...current, draft, original: draftSignature(base), error: null, stale: false };
      });
      setStatus(
        changed > 0
          ? "Transaction un-reconciled."
          : "Nothing to un-reconcile — the transaction was already changed.",
      );
      setRefresh((n) => n + 1);
    } catch (e) {
      if (!mounted.current) return;
      setUnreconcileConfirm(null);
      setError(toUiErrorMessage(e));
      // A later failure (the transaction could not be read again) still leaves it un-reconciled:
      // the rows must show that.
      if (e instanceof TransactionNotFoundError || unreconciled) {
        keepErrorOnReload.current = true;
        setRefresh((n) => n + 1);
      }
    } finally {
      toggleInFlight.current = false;
      if (mounted.current) setToggleBusy(false);
    }
  }

  /** Counterpart account of a two-split row, or null for multi-split/degenerate rows. */
  const jumpTarget = useMemo(() => {
    if (selectedRow === null || selectedId === null) return null;
    const splits = selectedRow.transaction.splits;
    if (splits.length !== 2) return null;
    const other = splits.find((split) => split.account_id !== selectedId);
    return other === undefined ? null : other.account_id;
  }, [selectedRow, selectedId]);

  const dialogOpen =
    deleteConfirmId !== null ||
    unreconcileConfirm !== null ||
    discardPending !== null ||
    detailsOpen ||
    dialogTxId !== null ||
    moduleEdit !== null ||
    Object.values(openActions).some(Boolean);

  function setActionDialog(actionId: string, open: boolean) {
    setOpenActions((prev) => {
      if ((prev[actionId] ?? false) === open) return prev;
      return { ...prev, [actionId]: open };
    });
  }

  function handleActionDone(message: string) {
    clearMessages();
    setStatus(message);
    setRefresh((n) => n + 1);
    notifyAccountChange();
  }

  function handleDetailsSaved(result: {
    account: LedgerAccount;
    created: boolean;
    warning: string | null;
  }) {
    setDetailsOpen(false);
    keepErrorOnReload.current = result.warning !== null;
    loadFailed.current = false;
    setError(result.warning);
    setStatus(`Updated account "${result.account.name}".`);
    setRefresh((n) => n + 1);
    notifyAccountChange();
  }

  function onPageKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "d") return;
    const target = event.target as HTMLElement;
    if (target.closest("input, select, textarea")) return;
    event.preventDefault();
    if (dialogOpen || selectedRow === null) return;
    duplicateIntoBlank(selectedRow);
  }

  const reconcilable =
    onReconcile !== undefined && selectedAccount !== null && isReconcilable(selectedAccount.type);

  const headerTitle = selectedAccount === null ? "Register" : selectedAccount.name;
  const headerSubtitle =
    selectedAccount === null
      ? "Choose an account to see its register."
      : accountPath(selectedAccount, accountsById);

  // ---- entry rows ----------------------------------------------------------------------

  const activeDraft = activeEdit !== null ? activeEdit.draft : blank.draft;
  const activeTotals = splitTotals(activeDraft.splits);
  const splitReady =
    !activeDraft.splitView ||
    (!activeTotals.invalid && activeTotals.total === 0 && activeDraft.splits.length >= 2);
  const enterEnabled = (activeEdit !== null || blankDirty) && splitReady && !dialogOpen;
  const cancelEnabled = (activeEdit !== null || blankDirty) && !dialogOpen;
  const hasSomethingToSave = activeEdit !== null || blankDirty;
  const enterDescribedBy =
    hasSomethingToSave && activeDraft.splitView && !splitReady
      ? activeEdit !== null
        ? editImbalanceId
        : newImbalanceId
      : undefined;
  const enterTitle = !(activeEdit !== null || blankDirty)
    ? "Nothing to save"
    : !splitReady
      ? "The splits must balance before saving"
      : "Save the transaction";

  const editRow =
    activeEdit === null || rows === null
      ? null
      : (rows.find((r) => r.transaction_id === activeEdit.draft.transactionId) ?? null);

  function renderEntry(target: EntryTarget, state: BlankState, onUnreconcile?: () => void) {
    const totals = splitTotals(state.draft.splits);
    const editState = target === "edit" ? (state as EditState) : null;
    return (
      <EntryRow
        prefix={target === "new" ? "New" : "Edit"}
        draft={state.draft}
        error={state.error}
        columns={columns}
        showCheck={showCheck}
        payeeOptions={payeeOptions}
        transferOptions={transferOptions}
        splitOptions={splitOptions}
        pathOfText={pathOfText}
        placement={target === "new" ? "up" : "down"}
        imbalanceCents={totals.total}
        imbalanceInvalid={totals.invalid}
        imbalanceId={target === "new" ? newImbalanceId : editImbalanceId}
        dateRef={target === "new" ? blankDateRef : undefined}
        autoFocus={target === "edit"}
        onChange={(patch) => updateDraft(target, (d) => ({ ...d, ...patch }))}
        onSplitChange={(key, patch) => patchSplit(target, key, patch)}
        onRemoveSplit={(key) => removeSplit(target, key)}
        onKeyDown={(event) => onEntryKeyDown(target, event)}
        onFocus={target === "new" ? () => setBlankActive(true) : undefined}
        onUnreconcile={onUnreconcile}
        onReload={
          editState !== null && editState.stale === true && editState.error !== null
            ? () => void reloadEdit(editState.draft.transactionId as number)
            : undefined
        }
      />
    );
  }

  return (
    <section ref={rootRef} className="page register-page" onKeyDown={onPageKeyDown}>
      <PageHeader
        title={headerTitle}
        subtitle={headerSubtitle}
        actions={
          selectedAccount !== null && !isProtected(selectedAccount) ? (
            <Button
              onClick={() => {
                clearMessages();
                setDetailsOpen(true);
              }}
            >
              Account details
            </Button>
          ) : undefined
        }
      />

      {error !== null && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}
      <Toast message={status} onDismiss={() => setStatus(null)} />

      {!accountsLoaded ? (
        <Spinner label="Loading register…" />
      ) : (
        <>
          {pickerMode && (
            <div className="register-picker">
              <Field label="Register account">
                <Select
                  value={selectedId === null ? "" : String(selectedId)}
                  onChange={(e) => {
                    setChoice(e.target.value === "" ? null : Number.parseInt(e.target.value, 10));
                    setSelectedTxId(null);
                    setUnreconcileConfirm(null);
                    setDeleteConfirmId(null);
                  }}
                >
                  <option value="">Choose an account…</option>
                  {pickerAccounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {accountLabel(account)}
                    </option>
                  ))}
                </Select>
              </Field>
              <Checkbox
                label="Show closed accounts"
                checked={showClosed}
                onChange={(e) => setShowClosed(e.target.checked)}
              />
            </div>
          )}

          {selectedAccount?.archived === true ? (
            <InlineAlert tone="info">
              This account is closed. Its transactions can still be edited; reopen it from Account
              details.
            </InlineAlert>
          ) : null}

          {selectedAccount === null ? (
            <EmptyState
              title="Choose an account"
              description="Pick an account above to open its register."
            />
          ) : (
            <>
              <div className="register-view" role="group" aria-label="View">
                <Field label="From date">
                  <DateInput
                    key={dateFieldsKey}
                    ref={fromRef}
                    value={from}
                    onChange={(iso) => changeDates(() => setFrom(iso))}
                  />
                </Field>
                <Field label="To date">
                  <DateInput
                    key={dateFieldsKey}
                    value={to}
                    onChange={(iso) => changeDates(() => setTo(iso))}
                  />
                </Field>
                <div className="register-view__all">
                  <Button
                    disabled={!rangeSet}
                    aria-describedby={rangeSet ? undefined : showAllReasonId}
                    onClick={showAllDates}
                  >
                    Show all dates
                  </Button>
                  {!rangeSet && (
                    <span id={showAllReasonId} className="ui-action-reason">
                      Both dates are empty, so every transaction is already shown.
                    </span>
                  )}
                </div>
              </div>

              <Toolbar aria-label="Register actions">
                <ToolbarButton
                  label="Add transaction"
                  icon={<Plus size={16} />}
                  disabled={isHolding}
                  title={
                    isHolding ? editors.find((e) => e.holdingNotice)?.holdingNotice : undefined
                  }
                  onClick={focusBlank}
                />
                <ToolbarButton
                  label="Edit"
                  icon={<Pencil size={16} />}
                  disabled={selectedRow === null}
                  onClick={() => selectedRow !== null && requestEdit(selectedRow)}
                />
                <ToolbarButton
                  label="Edit in dialog"
                  icon={<SquarePen size={16} />}
                  disabled={selectedRow === null || bookReadOnly || dialogOpen}
                  onClick={() => {
                    if (selectedRow === null) return;
                    if (editorFor(selectedRow.transaction) !== null) {
                      requestEdit(selectedRow);
                      return;
                    }
                    const id = selectedRow.transaction_id;
                    guarded(() => {
                      setEdit(null);
                      setDialogTxId(id);
                    });
                  }}
                />
                <ToolbarButton
                  label="Delete"
                  icon={<Trash2 size={16} />}
                  variant="danger"
                  disabled={selectedRow === null}
                  onClick={() => {
                    if (selectedRow === null) return;
                    clearMessages();
                    // A split reconciled here or in another account locks the transaction: say
                    // where, instead of asking to confirm a delete that would be refused.
                    const lockedIn = reconciledAccountIds(selectedRow.transaction);
                    if (lockedIn.length > 0) {
                      setError(
                        reconciledLockMessage(
                          selectedRow.transaction,
                          lockedIn.map((id) => accountsById.get(id)?.name ?? "another account"),
                          "deleted",
                        ),
                      );
                      return;
                    }
                    setDeleteConfirmId(selectedRow.transaction_id);
                  }}
                />
                <ToolbarButton
                  label="Duplicate"
                  icon={<Copy size={16} />}
                  shortcut="Ctrl+D"
                  disabled={selectedRow === null || hasQuantity(selectedRow.transaction)}
                  onClick={() => selectedRow !== null && duplicateIntoBlank(selectedRow)}
                />
                <ToolbarButton
                  label="Jump"
                  icon={<ArrowRightLeft size={16} />}
                  disabled={jumpTarget === null || onOpenRegister === undefined}
                  title={
                    jumpTarget === null
                      ? "Select a two-split transaction to jump to its other account"
                      : onOpenRegister === undefined
                        ? "Jumping to another register is not available here"
                        : "Open the counterpart account's register"
                  }
                  onClick={() => {
                    if (jumpTarget !== null) onOpenRegister?.(jumpTarget);
                  }}
                />
                <ToolbarButton
                  label="Statements"
                  icon={<FileText size={16} />}
                  disabled={selectedAccount === null}
                  title="Statements stored for this account"
                  onClick={() => setStatementsOpen(true)}
                />
                <ToolbarButton
                  label="Reconcile"
                  icon={<CheckCheck size={16} />}
                  disabled={!reconcilable}
                  onClick={() => {
                    if (reconcilable) onReconcile(selectedAccount.id);
                  }}
                />
                {registerActions(installedOnly(BUILT_IN_MODULES, installedIds)).map((action) => (
                  <ModuleSlot
                    key={`${selectedId}:${action.id}`}
                    modules={BUILT_IN_MODULES}
                    slot={action}
                    onError={() => setActionDialog(action.id, false)}
                  >
                    <action.component
                      repos={repos}
                      transactionId={selectedRow?.transaction_id ?? null}
                      refreshKey={refresh}
                      onStart={clearMessages}
                      onDialogOpenChange={(open) => setActionDialog(action.id, open)}
                      onDone={handleActionDone}
                    />
                  </ModuleSlot>
                ))}
                <ToolbarButton
                  label="Enter"
                  icon={<Check size={16} />}
                  variant="primary"
                  disabled={!enterEnabled}
                  aria-describedby={enterDescribedBy}
                  title={enterTitle}
                  onClick={() => void save(activeEdit !== null ? "edit" : "new")}
                />
                <ToolbarButton
                  label="Cancel"
                  icon={<X size={16} />}
                  disabled={!cancelEnabled}
                  title={cancelEnabled ? "Discard the entry" : "Nothing to cancel"}
                  onClick={requestCancel}
                />
                {!bookReadOnly && (
                  <ToolbarButton
                    label="Select"
                    icon={<ListChecks size={16} />}
                    aria-pressed={selectMode}
                    title="Tick transactions to move them to another category"
                    onClick={() => {
                      if (selectMode) {
                        setSelectMode(false);
                        setCheckedState({ accountId: selectedId, ids: new Set() });
                      } else {
                        guarded(() => {
                          setEdit(null);
                          setSelectMode(true);
                        });
                      }
                    }}
                  />
                )}
                <ToolbarButton
                  label="Split"
                  icon={<Split size={16} />}
                  disabled={dialogOpen}
                  title="Split the selected, edited or new transaction across accounts"
                  onClick={toggleSplit}
                />
                <span className="register-find">
                  <TextInput
                    ref={findRef}
                    type="search"
                    name="register-find"
                    autoComplete="off"
                    aria-label="Find in register"
                    placeholder="Find payee, memo, amount…"
                    value={findText}
                    onChange={(event) => setFindText(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key !== "Escape" || findText === "") return;
                      event.preventDefault();
                      event.stopPropagation();
                      clearFind();
                    }}
                  />
                </span>
              </Toolbar>

              {findActive && rows !== null && !(rows.length > 0 && shownRows?.length === 0) && (
                <p className="register-find-count" aria-live="polite">
                  <span>
                    Showing {shownRows?.length ?? 0} of {rows.length} transactions
                  </span>
                  <Button size="sm" onClick={clearFind}>
                    Clear
                  </Button>
                </p>
              )}

              {rows === null ? (
                <Spinner label="Loading register…" />
              ) : (
                <>
                  {selectMode && !bookReadOnly && (
                    <MoveSelectionBar
                      count={checkedIds.size}
                      onMove={() =>
                        guarded(() => {
                          setEdit(null);
                          categoryMove.openMove({ transactionIds: [...checkedIds] });
                        })
                      }
                      onClear={() => setCheckedState({ accountId: selectedId, ids: new Set() })}
                    />
                  )}
                  <RegisterGrid
                    rows={shownRows ?? rows}
                    accountType={selectedAccount.type}
                    accountSubtype={selectedAccount.subtype}
                    showCheck={showCheck}
                    checkSort={checkSort}
                    onCheckSortChange={setCheckSort}
                    payeesById={payeesById}
                    selectedId={selectedRow === null ? null : selectedRow.transaction_id}
                    today={today}
                    toggleBusy={toggleBusy}
                    onSelect={requestSelect}
                    onEdit={(row) => requestEdit(row)}
                    onToggleR={(row) => void handleReconcileClick(row)}
                    editingId={activeEdit === null ? null : activeEdit.draft.transactionId}
                    editNode={
                      activeEdit === null
                        ? null
                        : renderEntry(
                            "edit",
                            activeEdit,
                            editRow !== null && editRow.reconcile_state === "y"
                              ? () => void handleReconcileClick(editRow)
                              : undefined,
                          )
                    }
                    entryNode={isHolding ? null : renderEntry("new", blank)}
                    holding={holdingColumns}
                    {...(selectMode && !bookReadOnly
                      ? {
                          checkedIds,
                          onCheckedChange: (ids: Set<number>) =>
                            setCheckedState({ accountId: selectedId, ids }),
                        }
                      : {})}
                  />
                  {findActive && rows.length > 0 && shownRows?.length === 0 && (
                    <EmptyState
                      title={`No transactions match “${findText.trim()}”.`}
                      action={<Button onClick={clearFind}>Clear</Button>}
                    />
                  )}
                  {rows.length === 0 &&
                    rowsSettled &&
                    hasOtherDates !== null &&
                    (hasOtherDates ? (
                      <EmptyState
                        title="No transactions in the shown dates"
                        description="This account has transactions on other dates."
                        action={<Button onClick={showAllDates}>Show all dates</Button>}
                      />
                    ) : isHolding ? (
                      <EmptyState
                        title="No transactions"
                        description={
                          installedIds.has("investments")
                            ? "Investment transactions are recorded from Investments › Portfolio."
                            : "Install Investments on Settings → Modules to manage holdings."
                        }
                      />
                    ) : (
                      <EmptyState
                        title="No transactions"
                        description="Add a transaction in the entry row, or widen the date range."
                        action={<Button onClick={focusBlank}>Add transaction</Button>}
                      />
                    ))}
                </>
              )}

              <footer className="register-footer" aria-label="Register summary">
                {summary?.error != null ? (
                  <InlineAlert tone="error">{summary.error}</InlineAlert>
                ) : summaryItems !== null ? (
                  <StatusBar items={summaryItems} />
                ) : (
                  <Spinner label="Loading summary…" />
                )}
              </footer>
            </>
          )}
        </>
      )}

      {dialogTxId !== null && (
        <EditTransactionDialog
          repos={repos}
          transactionId={dialogTxId}
          onClose={() => {
            dialogRowRef.current = dialogTxId;
            setDialogTxId(null);
          }}
          onSaved={(savedId) => {
            setDialogTxId(null);
            clearMessages();
            setStatus("Transaction updated.");
            setSelectedTxId(savedId);
            setRefresh((n) => n + 1);
            notifyAccountChange();
            dialogRowRef.current = savedId;
          }}
        />
      )}
      {moduleEdit !== null && (
        <moduleEdit.editor.Editor
          repos={repos}
          transactionId={moduleEdit.transactionId}
          onClose={() => setModuleEdit(null)}
          onSaved={(message) => {
            setModuleEdit(null);
            clearMessages();
            setStatus(message ?? "Transaction updated.");
            setRefresh((n) => n + 1);
            notifyAccountChange();
          }}
        />
      )}
      {detailsOpen && selectedAccount !== null && (
        <AccountDetailsDialog
          key={selectedAccount.id}
          repos={repos}
          target={{ mode: "view", accountId: selectedAccount.id }}
          onClose={() => setDetailsOpen(false)}
          onSaved={handleDetailsSaved}
          onClosedChange={(account, closed) => {
            setError(null);
            setStatus(`${closed ? "Closed" : "Reopened"} account "${account.name}".`);
            setRefresh((n) => n + 1);
            notifyAccountChange();
          }}
        />
      )}
      {statementsOpen && selectedAccount !== null && (
        <AccountStatementsPanel
          key={selectedAccount.id}
          repos={repos}
          account={{ id: selectedAccount.id, name: selectedAccount.name }}
          onClose={() => setStatementsOpen(false)}
          onImportStatement={onImportStatement}
        />
      )}
      {categoryMove.element}
      <ConfirmDialog
        open={deleteConfirmId !== null}
        title="Delete transaction"
        message="Delete this transaction?"
        confirmLabel="Confirm delete"
        cancelLabel="Keep"
        tone="danger"
        onConfirm={() => deleteConfirmId !== null && void handleConfirmDelete(deleteConfirmId)}
        onCancel={() => setDeleteConfirmId(null)}
      />
      <ConfirmDialog
        open={unreconcileConfirm !== null}
        title="Un-reconcile transaction"
        message={
          unreconcileConfirm?.otherLocked === true
            ? "Un-reconcile this transaction for this account? It stays locked until its reconciled splits in other accounts are un-reconciled too."
            : "Un-reconcile this transaction? It becomes editable again."
        }
        confirmLabel="Confirm un-reconcile"
        onConfirm={() =>
          unreconcileConfirm !== null && void handleConfirmUnreconcile(unreconcileConfirm)
        }
        onCancel={() => setUnreconcileConfirm(null)}
      />
      <ConfirmDialog
        open={discardPending !== null}
        title="Discard changes?"
        message="The row being edited has unsaved changes. Discard them?"
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        tone="danger"
        onConfirm={() => {
          const pending = discardPending;
          setDiscardPending(null);
          pending?.run();
        }}
        onCancel={() => {
          setDiscardPending(null);
          if (discardPending?.dates !== true) return;
          setDateFieldsKey((n) => n + 1);
          requestAnimationFrame(() => fromRef.current?.focus());
        }}
      />
    </section>
  );
}
