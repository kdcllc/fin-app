import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type JSX } from "react";
import { Button, ConfirmDialog, Dialog, InlineAlert, Spinner } from "../../components";
import {
  reopenAccount,
  saveAccountWithBankDetails,
  type AccountType,
  type BankDetails,
  type LedgerAccount,
  type Repositories,
  type StatementNumbers,
  type TaxLine,
} from "../../core";
import { useBookReadOnly } from "../../book-access";
import { useAccountChanges } from "../../account-changes";
import { BUILT_IN_MODULES } from "../../modules/built-in";
import { categorySettings } from "../../modules/registry";
import { useInstalledModules } from "../../modules/use-installed-modules";
import { isProtected, taxLineOptionText, toUiErrorMessage } from "./account-utils";
import {
  ALL_ACCOUNT_TYPES,
  buildSave,
  controlName,
  firstInvalid,
  formShape,
  formsEqual,
  initialAddForm,
  initialEditForm,
  parentOptionsFor,
  validateForm,
  type DetailsFormErrors,
  type DetailsFormKey,
  type DetailsFormState,
} from "./account-details-form";
import { AccountDetailsForm } from "./AccountDetailsForm";
import { AccountDetailsView } from "./AccountDetailsView";
import { CloseAccountDialog } from "./CloseAccountDialog";

export type AccountDetailsTarget =
  { mode: "view" | "edit"; accountId: number } | { mode: "add"; parentId: number | null };

export interface AccountDetailsDialogProps {
  repos: Repositories;
  /** Mount the dialog only while it is open. */
  target: AccountDetailsTarget;
  /** Add mode: parent types offered; default all five types. */
  allowedTypes?: readonly AccountType[];
  onClose: () => void;
  onSaved: (result: { account: LedgerAccount; created: boolean; warning: string | null }) => void;
  /** Called after the account was closed or reopened from the view; the dialog stays open. */
  onClosedChange?: (account: LedgerAccount, closed: boolean) => void;
}

interface Loaded {
  accounts: LedgerAccount[];
  accountsById: Map<number, LedgerAccount>;
  account: LedgerAccount | null;
  taxLines: TaxLine[];
  taxLoaded: boolean;
  taxLineId: number | null;
  details: BankDetails | null;
  bankLoaded: boolean;
  suggestion: StatementNumbers | null;
}

type LoadState =
  { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; data: Loaded };

type Mode = "view" | "edit" | "add";

const MISSING = "This account no longer exists.";

async function loadAll(repos: Repositories, target: AccountDetailsTarget): Promise<Loaded> {
  const accountId = target.mode === "add" ? null : target.accountId;
  const [accountsResult, taxResult, bankResult, statementResult] = await Promise.allSettled([
    repos.ledger.listAccounts(),
    Promise.all([repos.taxLines.list(), repos.taxLines.listMappings()]),
    accountId === null ? Promise.resolve(null) : repos.bankDetails.get(accountId),
    accountId === null ? Promise.resolve(null) : repos.bankDetails.statementNumbers(accountId),
  ]);
  if (accountsResult.status === "rejected") throw accountsResult.reason;
  const accounts = accountsResult.value;
  const account = accountId === null ? null : (accounts.find((a) => a.id === accountId) ?? null);
  if (accountId !== null && account === null) throw new Error(MISSING);
  const taxLoaded = taxResult.status === "fulfilled";
  const taxLines = taxResult.status === "fulfilled" ? taxResult.value[0] : [];
  const mapping =
    taxResult.status === "fulfilled" && accountId !== null
      ? taxResult.value[1].find((m) => m.accountId === accountId)
      : undefined;
  return {
    accounts,
    accountsById: new Map(accounts.map((a) => [a.id, a])),
    account,
    taxLines,
    taxLoaded,
    taxLineId: mapping?.taxLineId ?? null,
    details: bankResult.status === "fulfilled" ? bankResult.value : null,
    bankLoaded: bankResult.status === "fulfilled",
    suggestion: statementResult.status === "fulfilled" ? statementResult.value : null,
  };
}

function groupTaxLines(lines: TaxLine[]): Array<{ form: string; lines: TaxLine[] }> {
  const groups: Array<{ form: string; lines: TaxLine[] }> = [];
  for (const line of lines) {
    const group = groups.find((g) => g.form === line.form);
    if (group === undefined) groups.push({ form: line.form, lines: [line] });
    else group.lines.push(line);
  }
  return groups;
}

export function AccountDetailsDialog({
  repos,
  target,
  allowedTypes = ALL_ACCOUNT_TYPES,
  onClose,
  onSaved,
  onClosedChange,
}: AccountDetailsDialogProps): JSX.Element {
  const readOnly = useBookReadOnly();
  const { installedIds } = useInstalledModules(repos);
  // Other open pages (a category list) show the setting too, so they must hear about a change.
  const { notify: notifyAccountChange } = useAccountChanges();
  const activeSettings = useMemo(
    () => categorySettings(BUILT_IN_MODULES.filter((m) => installedIds.has(m.id))),
    [installedIds],
  );
  const formId = useId();
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [mode, setMode] = useState<Mode>(target.mode);
  const [form, setForm] = useState<DetailsFormState | null>(null);
  const [initial, setInitial] = useState<DetailsFormState | null>(null);
  const [errors, setErrors] = useState<DetailsFormErrors>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [closeOpen, setCloseOpen] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);
  const focusEditRef = useRef(false);
  const [initialFocus, setInitialFocus] = useState<"name" | "bank_name">("name");
  const lastEditedRef = useRef<string | null>(null);
  const keepEditingRef = useRef(false);
  const busyRef = useRef(false);
  const editRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const openedInView = target.mode === "view";

  useEffect(() => {
    let cancelled = false;
    loadAll(repos, target).then(
      (data) => {
        if (cancelled) return;
        if (target.mode !== "view") {
          const start =
            data.account === null
              ? initialAddForm(target.mode === "add" ? target.parentId : null)
              : initialEditForm(data.account, data.details, data.taxLineId);
          setForm(start);
          setInitial(start);
        }
        setLoad({ kind: "ready", data });
      },
      (error: unknown) => {
        if (cancelled) return;
        setLoad({
          kind: "error",
          message:
            error instanceof Error && error.message === MISSING
              ? MISSING
              : "Couldn't load the account details.",
        });
      },
    );
    return () => {
      cancelled = true;
    };
    // The target is fixed for the life of the dialog: it is mounted only while open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repos]);

  const data = load.kind === "ready" ? load.data : null;
  const editing = data?.account ?? null;

  const shapeOf = (state: DetailsFormState) =>
    formShape(
      state,
      data?.accountsById ?? new Map(),
      editing,
      data?.details ?? null,
      data?.bankLoaded ?? false,
    );

  const parentOptions = useMemo(
    () => (data === null ? [] : parentOptionsFor(data.accounts, editing, allowedTypes)),
    [data, editing, allowedTypes],
  );
  const taxLineGroups = useMemo(() => groupTaxLines(data?.taxLines ?? []), [data]);

  useEffect(() => {
    if (mode === "view" && focusEditRef.current) {
      focusEditRef.current = false;
      (editRef.current ?? closeRef.current)?.focus();
    }
  }, [mode]);

  // Keep focus inside the dialog when the control that had it goes away or is disabled.
  useEffect(() => {
    if (!readOnly || confirmOpen) return;
    // This dialog, found from its own footer buttons (never the first one on the page).
    const dialog = (closeRef.current ?? cancelRef.current)?.closest("dialog") ?? null;
    const active = document.activeElement as HTMLElement | null;
    const lost =
      active === null ||
      active === document.body ||
      !dialog?.contains(active) ||
      (active as HTMLButtonElement).disabled === true;
    if (dialog !== null && lost) {
      (
        closeRef.current ??
        dialog.querySelector<HTMLElement>(".ui-dialog__footer button:not(:disabled)")
      )?.focus();
    }
  }, [readOnly, confirmOpen]);

  // After "Keep editing" the prompt hands focus back to the button that opened it; if a field
  // was edited, the field edited last is the better place. Runs after the prompt's own cleanup.
  useEffect(() => {
    if (confirmOpen || !keepEditingRef.current) return;
    keepEditingRef.current = false;
    const form = document.getElementById(formId);
    // The book may have turned read-only while the prompt was open: show the reason again.
    form
      ?.querySelector<HTMLElement>("[data-read-only-note]")
      ?.scrollIntoView?.({ block: "nearest" });
    const name = lastEditedRef.current;
    if (name === null) return;
    form?.querySelector<HTMLElement>(`[name="${name}"]`)?.focus();
  }, [confirmOpen, formId]);

  // A failed save moves focus to the error so it is read out and scrolled into view.
  useEffect(() => {
    if (!busy && saveError !== null) {
      document.getElementById(`${formId}-error`)?.focus();
    }
  }, [busy, saveError, formId]);

  function applyForm(next: DetailsFormState) {
    setForm(next);
    setErrors((prev) => {
      const keys = Object.keys(prev) as DetailsFormKey[];
      if (keys.length === 0) return prev;
      const all = validateForm(next, shapeOf(next));
      const out: DetailsFormErrors = {};
      for (const key of keys) if (all[key] !== undefined) out[key] = all[key];
      return out;
    });
  }

  function blurField(key: DetailsFormKey) {
    if (form === null) return;
    const message = validateForm(form, shapeOf(form))[key];
    setErrors((prev) => {
      const next = { ...prev };
      if (message === undefined) delete next[key];
      else next[key] = message;
      return next;
    });
  }

  function startEdit(focus: "name" | "bank_name" = "name") {
    if (data === null || data.account === null) return;
    setInitialFocus(focus);
    lastEditedRef.current = null;
    const start = initialEditForm(data.account, data.details, data.taxLineId);
    setForm(start);
    setInitial(start);
    setErrors({});
    setSaveError(null);
    setMode("edit");
  }

  const dirty = form !== null && initial !== null && !formsEqual(form, initial);

  function leaveEdit() {
    setConfirmOpen(false);
    if (mode === "edit" && openedInView) {
      setErrors({});
      setSaveError(null);
      focusEditRef.current = true;
      setMode("view");
    } else {
      onClose();
    }
  }

  function requestClose() {
    if (busyRef.current) return;
    if (mode === "view") onClose();
    else if (dirty) setConfirmOpen(true);
    else leaveEdit();
  }

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (busyRef.current || readOnly || form === null || data === null) return;
    const shape = shapeOf(form);
    const found = validateForm(form, shape);
    setErrors(found);
    const first = firstInvalid(found);
    if (first !== null) {
      document
        .getElementById(formId)
        ?.querySelector<HTMLElement>(`[name="${controlName(first)}"]`)
        ?.focus();
      return;
    }
    const built = buildSave(form, shape, editing, data.taxLineId, data.taxLoaded);
    busyRef.current = true;
    setBusy(true);
    setSaveError(null);
    let account: LedgerAccount;
    try {
      account = await saveAccountWithBankDetails(repos, built.save);
    } catch (error) {
      setSaveError(toUiErrorMessage(error));
      busyRef.current = false;
      setBusy(false);
      return;
    }
    let warning: string | null = null;
    if (built.taxLine !== undefined) {
      try {
        await repos.taxLines.setAccountTaxLine(account.id, built.taxLine.id);
      } catch (error) {
        warning = `Account saved, but the tax line was not saved: ${toUiErrorMessage(error)}`;
      }
    }
    onSaved({ account, created: editing === null, warning });
    busyRef.current = false;
    setBusy(false);
  }

  /** Shows the new closed state in the open view and tells the page. */
  function applyClosed(account: LedgerAccount, closed: boolean) {
    const next = { ...account, archived: closed };
    setLoad((prev) =>
      prev.kind !== "ready"
        ? prev
        : {
            kind: "ready",
            data: {
              ...prev.data,
              account: next,
              accounts: prev.data.accounts.map((a) => (a.id === next.id ? next : a)),
              accountsById: new Map(prev.data.accountsById).set(next.id, next),
            },
          },
    );
    onClosedChange?.(next, closed);
  }

  async function reopen(account: LedgerAccount) {
    if (busyRef.current) return;
    busyRef.current = true;
    setCloseError(null);
    try {
      await reopenAccount(repos, account.id);
      applyClosed(account, false);
    } catch (error) {
      setCloseError(toUiErrorMessage(error));
    } finally {
      busyRef.current = false;
    }
  }

  function useSuggestion() {
    if (form === null || data?.suggestion == null) return;
    const shape = shapeOf(form);
    const details = { ...form.details };
    if (details.account_number.trim() === "" && data.suggestion.account_number !== null) {
      details.account_number = data.suggestion.account_number;
    }
    if (
      shape.fields.includes("routing_number") &&
      details.routing_number.trim() === "" &&
      data.suggestion.routing_number !== null
    ) {
      details.routing_number = data.suggestion.routing_number;
    }
    applyForm({ ...form, details });
    // The suggestion disappears; keep focus on the field it filled.
    document.getElementById(formId)?.querySelector<HTMLElement>('[name="account_number"]')?.focus();
  }

  const title =
    mode === "add" ? "New account" : mode === "edit" ? "Edit account" : "Account details";

  let body: JSX.Element;
  let footer: JSX.Element;
  if (load.kind === "ready" && mode === "view" && data !== null && data.account !== null) {
    const taxLine = data.taxLines.find((l) => l.id === data.taxLineId);
    body = (
      <AccountDetailsView
        account={data.account}
        accountsById={data.accountsById}
        details={data.details}
        bankLoaded={data.bankLoaded}
        taxLineText={
          !data.taxLoaded
            ? "Couldn't be loaded."
            : taxLine === undefined
              ? null
              : `${taxLine.form}: ${taxLineOptionText(taxLine)}`
        }
        readOnly={readOnly}
        closeError={closeError}
        onAddDetails={() => startEdit("bank_name")}
        categorySettings={activeSettings}
        repos={repos}
        onCategorySettingChanged={notifyAccountChange}
      />
    );
    footer = (
      <>
        {!isProtected(data.account) ? (
          <Button
            key="toggle-closed"
            className="account-details__toggle-closed"
            variant={data.account.archived ? "secondary" : "danger"}
            disabled={readOnly}
            title={readOnly ? "This book is read-only." : undefined}
            onClick={() => {
              const account = data.account;
              if (account === null) return;
              if (account.archived) void reopen(account);
              else {
                setCloseError(null);
                setCloseOpen(true);
              }
            }}
          >
            {data.account.archived ? "Reopen account" : "Close account"}
          </Button>
        ) : null}
        {!readOnly && !isProtected(data.account) ? (
          <Button key="edit" ref={editRef} variant="primary" onClick={() => startEdit()}>
            Edit
          </Button>
        ) : null}
        <Button key="close" ref={closeRef} onClick={onClose}>
          Close
        </Button>
      </>
    );
  } else if (load.kind === "ready" && data !== null && mode !== "view" && form !== null) {
    const shape = shapeOf(form);
    const suggestedNumber = data.suggestion?.account_number ?? null;
    const suggestion =
      mode === "edit" &&
      suggestedNumber !== null &&
      shape.fields.includes("account_number") &&
      form.details.account_number.trim() === ""
        ? suggestedNumber.slice(-4)
        : null;
    body = (
      <AccountDetailsForm
        formId={formId}
        form={form}
        errors={errors}
        shape={shape}
        accountsById={data.accountsById}
        parentOptions={parentOptions}
        editing={editing}
        taxLineGroups={taxLineGroups}
        taxLoaded={data.taxLoaded}
        bankLoaded={data.bankLoaded}
        hiddenNote={shape.hiddenDetails}
        suggestion={suggestion}
        initialFocus={initialFocus}
        onEdited={(name) => {
          lastEditedRef.current = name;
        }}
        error={saveError}
        errorId={`${formId}-error`}
        readOnly={readOnly}
        onChange={applyForm}
        onBlurField={blurField}
        onUseSuggestion={useSuggestion}
        onSubmit={(e) => void submit(e)}
      />
    );
    footer = (
      <>
        <Button key="cancel" ref={cancelRef} onClick={requestClose}>
          Cancel
        </Button>
        <Button
          key="submit"
          type="submit"
          form={formId}
          variant="primary"
          loading={busy}
          disabled={readOnly}
        >
          {mode === "add" ? "Create account" : "Save changes"}
        </Button>
      </>
    );
  } else {
    body =
      load.kind === "error" ? <InlineAlert tone="error">{load.message}</InlineAlert> : <Spinner />;
    footer = (
      <>
        <Button key="close" ref={closeRef} onClick={onClose}>
          Close
        </Button>
      </>
    );
  }

  return (
    <>
      <Dialog
        open
        title={title}
        className="account-details-dialog"
        onClose={() => {
          if (!busy) requestClose();
        }}
        footer={footer}
      >
        {body}
      </Dialog>
      {closeOpen && data?.account != null ? (
        <CloseAccountDialog
          repos={repos}
          account={data.account}
          onClosed={(account) => {
            setCloseOpen(false);
            applyClosed(account, true);
          }}
          onCancel={() => setCloseOpen(false)}
        />
      ) : null}
      <ConfirmDialog
        open={confirmOpen}
        title="Discard changes?"
        message="Your changes to this account haven't been saved."
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        tone="danger"
        onConfirm={leaveEdit}
        onCancel={() => {
          keepEditingRef.current = true;
          setConfirmOpen(false);
        }}
      />
    </>
  );
}
