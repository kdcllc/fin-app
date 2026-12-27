/**
 * Edit one transaction in a dialog: payee, date, amount, account, category, memo, check number,
 * and the lines of a split payment. The rules are the Register's: `draft.ts` builds and validates
 * the draft and core `updateTransaction` stores it. Mount it only while it is shown.
 */
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import {
  ActionReason,
  Button,
  ConfirmDialog,
  DateInput,
  Dialog,
  Field,
  InlineAlert,
  Select,
  TextInput,
} from "../../components";
import {
  CHECK_NUMBER_MAX_LENGTH,
  StaleTransactionError,
  assertTransactionUnchanged,
  createManualPayment,
  formatLocalIsoDate,
  getTransaction,
  updateManualPayment,
  updateTransaction,
  type Account,
  type Category,
  type LedgerAccount,
  type Payee,
  type Repositories,
  type Transaction,
} from "../../core";
import {
  draftFromTransaction,
  draftSignature,
  resolveAccount,
  validateDraft,
  type AccountChoice,
  type Draft,
  type EntryErrorField,
} from "../register/draft";
import { parseCurrencyToCents } from "../../ui-format";
import { RECONCILED_HINT, RECONCILED_HINT_WITH_CHECK } from "../register/EntryRow";
import {
  accountPath,
  amountColumns,
  hasCheckColumn,
  isFunding,
  toUiErrorMessage,
} from "../register/helpers";

export interface EditTransactionDialogProps {
  repos: Repositories;
  /** The transaction to edit; `null` opens a new payment. */
  transactionId: number | null;
  /** The payee may not be emptied (Payments lists only transactions that have one). */
  requirePayee?: boolean;
  /** Called after the transaction was stored. */
  onSaved: (transactionId: number) => void;
  onClose: () => void;
  /** A new payment only: values filled in when the dialog opens (a bill to pay, for example). */
  initialPayment?: NewPaymentPrefill;
}

export interface NewPaymentPrefill {
  payeeName: string;
  /** Dollars text, as typed in the amount box. */
  amountText?: string;
  /** ISO date; default today. */
  date?: string;
  /** The exact payee to use, even when archived (so no second payee is created). */
  payeeId?: number;
  /** The recurring bill this payment pays and its month (`YYYY-MM`); the page links the saved payment. */
  recurringBillId?: number;
  period?: string;
}

const STALE_MESSAGE = "This transaction was changed somewhere else.";

/** Moves focus to the first usable field once the form content is on screen. */
function useFocusFirstField(ready: boolean, form: RefObject<HTMLFormElement | null>) {
  useEffect(() => {
    if (!ready) return;
    form.current
      ?.querySelector<HTMLElement>("input:not(:disabled):not([hidden]), select:not(:disabled)")
      ?.focus();
  }, [ready, form]);
}

interface Loaded {
  tx: Transaction;
  accounts: LedgerAccount[];
  payees: Payee[];
  choices: AccountChoice[];
  baseline: string;
}

const FIELD_ERRORS: Array<EntryErrorField | null> = ["date", "check", "transfer", "amount"];

const isRoot = (a: LedgerAccount) => a.system_role?.startsWith("root_") === true;

function buildChoices(accounts: LedgerAccount[]): AccountChoice[] {
  const byId = new Map(accounts.filter((a) => !isRoot(a)).map((a) => [a.id, a]));
  return accounts
    .filter((a) => !isRoot(a) && !a.placeholder)
    .map((a) => ({ id: a.id, path: accountPath(a, byId), name: a.name, archived: a.archived }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** The funding account of the transaction when it has one: the Register's "current" account. */
function currentAccountOf(tx: Transaction, accounts: LedgerAccount[]): number {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const funding = tx.splits.find((s) => {
    const a = byId.get(s.account_id);
    return a !== undefined && isFunding(a);
  });
  return (funding ?? tx.splits[0]).account_id;
}

export function EditTransactionDialog(props: EditTransactionDialogProps) {
  return props.transactionId === null ? (
    <NewPaymentDialog
      repos={props.repos}
      onSaved={props.onSaved}
      onClose={props.onClose}
      initialPayment={props.initialPayment}
    />
  ) : (
    <ExistingTransactionDialog {...props} transactionId={props.transactionId} />
  );
}

function ExistingTransactionDialog({
  repos,
  transactionId,
  requirePayee = false,
  onSaved,
  onClose,
}: EditTransactionDialogProps & { transactionId: number }) {
  const [stale, setStale] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const busyRef = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [currentId, setCurrentId] = useState(0);
  const [error, setError] = useState<{ field: EntryErrorField | null; message: string } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const uid = useId();

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [tx, accounts, payees] = await Promise.all([
          getTransaction(repos.ledger, transactionId),
          repos.ledger.listAccounts(),
          repos.payees.list({ includeArchived: true }),
        ]);
        if (cancelled) return;
        if (tx === null) {
          setError({ field: null, message: "That transaction no longer exists." });
          return;
        }
        const choices = buildChoices(accounts);
        const byId = new Map(choices.map((c) => [c.id, c]));
        const current = currentAccountOf(tx, accounts);
        const payee = tx.payee_id === null ? undefined : payees.find((p) => p.id === tx.payee_id);
        const base = draftFromTransaction(tx, current, (id) => byId.get(id)?.path ?? String(id), {
          today: tx.date,
        });
        const next = { ...base, payeeText: payee?.name ?? "" };
        setLoaded({ tx, accounts, payees, choices, baseline: draftSignature(next) });
        setDraft(next);
        setCurrentId(current);
        setError(null);
        setStale(false);
      } catch (e) {
        if (!cancelled) setError({ field: null, message: toUiErrorMessage(e) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, transactionId, reloadKey]);
  useFocusFirstField(loaded !== null, formRef);

  const accountById = useMemo(
    () => new Map((loaded?.accounts ?? []).map((a) => [a.id, a])),
    [loaded],
  );
  const dirty = loaded !== null && draft !== null && draftSignature(draft) !== loaded.baseline;

  function requestClose() {
    if (busy) return;
    if (dirty) setConfirmClose(true);
    else onClose();
  }

  const update = (patch: Partial<Draft>) => setDraft((d) => (d === null ? d : { ...d, ...patch }));

  async function save() {
    if (loaded === null || draft === null || busyRef.current) return;
    const account = accountById.get(currentId);
    const columns = amountColumns(account?.type ?? "ASSET", account?.subtype ?? null);
    // No register is open here: a split payment may leave the account it was opened with.
    const lineIds = draft.splits.map((s) => resolveAccount(s.accountText, loaded.choices)?.id);
    const anchorId =
      draft.splitView && !lineIds.includes(currentId)
        ? (lineIds.find((id) => id !== undefined) ?? currentId)
        : currentId;
    const result = validateDraft(draft, {
      currentId: anchorId,
      choices: loaded.choices,
      firstColumn: columns.first,
      secondColumn: columns.second,
      checkColumn: account !== undefined && hasCheckColumn(account),
      uncategorizedId: loaded.accounts.find((a) => a.system_role === "uncategorized")?.id ?? null,
    });
    if (!result.ok) {
      setError({ field: result.field, message: result.message });
      return;
    }
    if (requirePayee && result.payeeText === "") {
      setError({
        field: null,
        message: "Payee is required here: a payment without one leaves the list.",
      });
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setStale(false);
    try {
      const { tx, payees } = loaded;
      // Check before anything is created: a conflict must leave no payee behind.
      await assertTransactionUnchanged(repos.ledger, transactionId, tx);
      const payeeBefore = payees.find((p) => p.id === tx.payee_id)?.name.trim() ?? "";
      let payee_id: number | null = null;
      if (result.payeeText === payeeBefore) {
        // Untouched: keep this payee, another one may have the same name.
        payee_id = tx.payee_id;
      } else if (result.payeeText !== "") {
        const wanted = result.payeeText.toLowerCase();
        const matches = payees.filter((p) => p.name.trim().toLowerCase() === wanted);
        const found = matches.find((p) => !p.archived) ?? matches[0];
        payee_id =
          found !== undefined
            ? found.id
            : (await repos.payees.insert({ name: result.payeeText })).id;
      }
      const stored = await updateTransaction(
        repos.ledger,
        transactionId,
        {
          date: result.date,
          payee_id,
          memo: result.memo,
          ...(result.checkNumber !== undefined ? { check_number: result.checkNumber } : {}),
          splits: result.splits,
        },
        { expected: tx },
      );
      if (stored === null) {
        setError({ field: null, message: "That transaction no longer exists." });
        busyRef.current = false;
        setBusy(false);
        return;
      }
      onSaved(transactionId);
    } catch (e) {
      if (e instanceof StaleTransactionError) {
        setStale(true);
        setError({ field: null, message: STALE_MESSAGE });
      } else {
        setError({ field: null, message: toUiErrorMessage(e) });
      }
      busyRef.current = false;
      setBusy(false);
    }
  }

  const account = accountById.get(currentId);
  const columns = amountColumns(account?.type ?? "ASSET", account?.subtype ?? null);
  const showCheck = account !== undefined && hasCheckColumn(account);
  const locked = draft?.reconciled === true;
  const options = (selected: string) =>
    (loaded?.choices ?? [])
      .filter((c) => !c.archived || (draft?.allowIds ?? []).includes(c.id) || c.path === selected)
      .map((c) => (
        <option key={c.id} value={c.path}>
          {c.archived ? `${c.path} (closed)` : c.path}
        </option>
      ));
  const bad = (field: EntryErrorField) => error?.field === field;
  const payeeMissing = requirePayee && error?.message.startsWith("Payee is required") === true;
  const payeeListId = `${uid}-payees`;

  return (
    <>
      <Dialog
        open
        title="Edit transaction"
        onClose={requestClose}
        className="edit-transaction-dialog"
        footer={
          <>
            <Button onClick={requestClose} disabled={busy}>
              Cancel
            </Button>
            <Button variant="primary" disabled={busy || draft === null} onClick={() => void save()}>
              Save transaction
            </Button>
          </>
        }
      >
        <form
          ref={formRef}
          className="entity-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          {error !== null && !FIELD_ERRORS.includes(error.field) && !payeeMissing && (
            <InlineAlert tone="error">
              {error.message}
              {stale && (
                <>
                  {" "}
                  <Button size="sm" onClick={() => setReloadKey((k) => k + 1)}>
                    Reload
                  </Button>
                </>
              )}
            </InlineAlert>
          )}
          {locked && (
            <ActionReason id={`${uid}-locked`}>
              {showCheck ? RECONCILED_HINT_WITH_CHECK : RECONCILED_HINT}
            </ActionReason>
          )}
          {draft !== null && loaded !== null && (
            <>
              <Field label="Date" error={bad("date") ? error?.message : undefined}>
                <DateInput
                  value={draft.date}
                  disabled={locked}
                  onChange={(value) => update({ date: value })}
                />
              </Field>
              <Field label="Payee" error={payeeMissing ? error?.message : undefined}>
                <TextInput
                  value={draft.payeeText}
                  list={payeeListId}
                  autoComplete="off"
                  onChange={(e) => update({ payeeText: e.currentTarget.value })}
                />
              </Field>
              <datalist id={payeeListId}>
                {loaded.payees
                  .filter((p) => !p.archived)
                  .map((p) => (
                    <option key={p.id} value={p.name} />
                  ))}
              </datalist>
              {!draft.splitView ? (
                <>
                  <Field label="Account">
                    <Select
                      value={
                        account === undefined
                          ? ""
                          : (loaded.choices.find((c) => c.id === currentId)?.path ?? "")
                      }
                      disabled={locked}
                      onChange={(e) => {
                        const choice = loaded.choices.find((c) => c.path === e.currentTarget.value);
                        if (choice !== undefined) setCurrentId(choice.id);
                      }}
                    >
                      {options(loaded.choices.find((c) => c.id === currentId)?.path ?? "")}
                    </Select>
                  </Field>
                  <Field label="Category" error={bad("transfer") ? error?.message : undefined}>
                    <Select
                      value={draft.transferText}
                      disabled={draft.otherState === "y"}
                      onChange={(e) => update({ transferText: e.currentTarget.value })}
                    >
                      {options(draft.transferText)}
                    </Select>
                  </Field>
                  <div className="edit-transaction__amounts">
                    <Field label={columns.first} error={bad("amount") ? error?.message : undefined}>
                      <TextInput
                        inputMode="decimal"
                        value={draft.debit}
                        disabled={locked}
                        autoComplete="off"
                        onChange={(e) => update({ debit: e.currentTarget.value })}
                      />
                    </Field>
                    <Field label={columns.second}>
                      <TextInput
                        inputMode="decimal"
                        value={draft.credit}
                        disabled={locked}
                        autoComplete="off"
                        onChange={(e) => update({ credit: e.currentTarget.value })}
                      />
                    </Field>
                  </div>
                </>
              ) : (
                <fieldset className="edit-transaction__splits">
                  <legend>Split lines</legend>
                  {draft.splits.map((split, index) => {
                    const setLine = (patch: Partial<typeof split>) =>
                      update({
                        splits: draft.splits.map((s) =>
                          s.key === split.key ? { ...s, ...patch } : s,
                        ),
                      });
                    return (
                      <div key={split.key} className="edit-transaction__split">
                        <Field label={`Account ${index + 1}`}>
                          <Select
                            value={split.accountText}
                            disabled={split.reconcileState === "y"}
                            onChange={(e) => setLine({ accountText: e.currentTarget.value })}
                          >
                            {options(split.accountText)}
                          </Select>
                        </Field>
                        <Field label={`${columns.first} ${index + 1}`}>
                          <TextInput
                            inputMode="decimal"
                            value={split.debit}
                            disabled={locked}
                            autoComplete="off"
                            onChange={(e) => setLine({ debit: e.currentTarget.value })}
                          />
                        </Field>
                        <Field label={`${columns.second} ${index + 1}`}>
                          <TextInput
                            inputMode="decimal"
                            value={split.credit}
                            disabled={locked}
                            autoComplete="off"
                            onChange={(e) => setLine({ credit: e.currentTarget.value })}
                          />
                        </Field>
                        <Field label={`Memo ${index + 1}`}>
                          <TextInput
                            value={split.memo}
                            autoComplete="off"
                            onChange={(e) => setLine({ memo: e.currentTarget.value })}
                          />
                        </Field>
                      </div>
                    );
                  })}
                </fieldset>
              )}
              <Field label="Memo">
                <TextInput
                  value={draft.memo}
                  autoComplete="off"
                  onChange={(e) => update({ memo: e.currentTarget.value })}
                />
              </Field>
              {showCheck && (
                <Field label="Check number" error={bad("check") ? error?.message : undefined}>
                  <TextInput
                    value={draft.checkNumber}
                    autoComplete="off"
                    onChange={(e) => update({ checkNumber: e.currentTarget.value })}
                  />
                </Field>
              )}
            </>
          )}
          <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
        </form>
      </Dialog>
      <ConfirmDialog
        open={confirmClose}
        title="Discard changes?"
        message="Your changes to this transaction have not been saved."
        confirmLabel="Discard"
        tone="danger"
        onConfirm={() => {
          setConfirmClose(false);
          onClose();
        }}
        onCancel={() => setConfirmClose(false)}
      />
    </>
  );
}

const norm = (text: string) => text.trim().toLowerCase();

interface PaymentForm {
  payee: string;
  accountId: string;
  categoryId: string;
  date: string;
  amount: string;
  memo: string;
  check: string;
}

/** A new payment: the same rows `createManualPayment` stores, entered in the standard dialog. */
function NewPaymentDialog({
  repos,
  onSaved,
  onClose,
  initialPayment,
}: Pick<EditTransactionDialogProps, "repos" | "onSaved" | "onClose" | "initialPayment">) {
  const uid = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [data, setData] = useState<{
    accounts: Account[];
    categories: Category[];
    payees: Payee[];
    checkIds: Set<number>;
  } | null>(null);
  const [form, setForm] = useState<PaymentForm>(() => ({
    payee: initialPayment?.payeeName ?? "",
    accountId: "",
    categoryId: "",
    date: initialPayment?.date ?? formatLocalIsoDate(new Date()),
    amount: initialPayment?.amountText ?? "",
    memo: "",
    check: "",
  }));
  /** Read once when the data loads; later prop changes do not refill the form. */
  const prefill = useRef(initialPayment);
  // A prefilled form is not a change: closing it untouched needs no confirm.
  const [baseline, setBaseline] = useState(() => JSON.stringify(form));
  const picked = useRef({ account: false, category: false });
  const busyRef = useRef(false);
  /** What an earlier failed save already stored, so saving again never repeats it. */
  const done = useRef<{ payee?: { name: string; id: number }; paymentId?: number }>({});
  const [busy, setBusy] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [errors, setErrors] = useState<
    Partial<Record<"payee" | "account" | "date" | "amount" | "check", string>>
  >({});
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [accounts, categories, payees, ledgerAccounts] = await Promise.all([
          repos.accounts.list(),
          repos.categories.list(),
          repos.payees.list({ includeArchived: true }),
          repos.ledger.listAccounts(),
        ]);
        if (cancelled) return;
        const checkIds = new Set(ledgerAccounts.filter((a) => hasCheckColumn(a)).map((a) => a.id));
        const openAccounts = accounts.filter((a) => !a.archived);
        const openCategories = categories.filter((c) => !c.archived);
        setData({ accounts: openAccounts, categories: openCategories, payees, checkIds });
        const prefillName = prefill.current?.payeeName;
        if (prefillName !== undefined && prefillName !== "") {
          // The prefilled payee brings its usual account and category, as if typed.
          const prefillId = prefill.current?.payeeId;
          const match =
            payees.find((p) => p.id === prefillId && norm(p.name) === norm(prefillName)) ??
            payees.find((p) => !p.archived && norm(p.name) === norm(prefillName));
          const account = openAccounts.find((a) => a.id === match?.default_account_id);
          const category = openCategories.find((c) => c.id === match?.default_category_id);
          setForm((f) => {
            const next = {
              ...f,
              accountId: f.accountId || String(account?.id ?? ""),
              categoryId: f.categoryId || String(category?.id ?? ""),
            };
            setBaseline(JSON.stringify(next));
            return next;
          });
        }
      } catch (e) {
        if (!cancelled) setFormError(toUiErrorMessage(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos]);
  useFocusFirstField(data !== null, formRef);

  const dirty = JSON.stringify(form) !== baseline;
  const set = (patch: Partial<PaymentForm>) => setForm((f) => ({ ...f, ...patch }));
  const accountOptions = data?.accounts ?? [];
  const showCheck = data !== null && data.checkIds.has(Number(form.accountId));

  function requestClose() {
    if (busyRef.current) return;
    if (dirty) setConfirmClose(true);
    else onClose();
  }

  function onPayeeChange(text: string) {
    const match = data?.payees.find((p) => !p.archived && norm(p.name) === norm(text));
    // Defaults fill only open choices, never replace one picked by hand, and leave with their payee.
    const account = data?.accounts.find((a) => a.id === match?.default_account_id);
    const category = data?.categories.find((c) => c.id === match?.default_category_id);
    set({
      payee: text,
      ...(picked.current.account ? {} : { accountId: String(account?.id ?? "") }),
      ...(picked.current.category ? {} : { categoryId: String(category?.id ?? "") }),
    });
  }

  async function save() {
    if (data === null || busyRef.current) return;
    const next: typeof errors = {};
    const payeeText = form.payee.trim();
    const cents = parseCurrencyToCents(form.amount);
    if (payeeText === "") next.payee = "Enter a payee.";
    if (form.accountId === "") next.account = "Choose an account.";
    if (form.date === "") next.date = "Enter a date.";
    const check = showCheck ? form.check.trim() : "";
    if (check.length > CHECK_NUMBER_MAX_LENGTH)
      next.check = `A check number can be at most ${CHECK_NUMBER_MAX_LENGTH} characters.`;
    if (cents === null) next.amount = "Enter an amount such as 45.67.";
    else if (cents <= 0) next.amount = "Amount must be greater than zero.";
    setErrors(next);
    setFormError(
      done.current.paymentId === undefined
        ? null
        : "The payment is stored, but not your last changes.",
    );
    if (Object.keys(next).length > 0 || cents === null) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const matches = data.payees.filter((p) => norm(p.name) === norm(payeeText));
      const preferredId = prefill.current?.payeeId;
      let payee =
        matches.find((p) => p.id === preferredId) ??
        matches.find((p) => !p.archived) ??
        matches[0] ??
        done.current.payee;
      if (payee === undefined || norm(payee.name) !== norm(payeeText)) {
        payee = await repos.payees.insert({ name: payeeText });
        done.current.payee = payee;
      }
      const input = {
        payee_id: payee.id,
        account_id: Number(form.accountId),
        category_id: form.categoryId === "" ? null : Number(form.categoryId),
        date: form.date,
        amount_cents: cents,
        memo: form.memo,
      };
      if (done.current.paymentId === undefined) {
        done.current.paymentId = (await createManualPayment(repos, input)).id;
      } else {
        await updateManualPayment(repos, done.current.paymentId, input);
      }
      const paymentId = done.current.paymentId;
      if (check !== "") {
        const stored = await getTransaction(repos.ledger, paymentId);
        if (stored !== null && stored.check_number !== check) {
          await updateTransaction(repos.ledger, paymentId, {
            date: stored.date,
            payee_id: stored.payee_id,
            memo: stored.memo,
            check_number: check,
            splits: stored.splits.map((s) => ({
              account_id: s.account_id,
              amount_cents: s.amount_cents,
              memo: s.memo,
            })),
          });
        }
      }
      onSaved(paymentId);
    } catch (e) {
      const reason = toUiErrorMessage(e);
      setFormError(
        done.current.paymentId === undefined
          ? reason
          : `The payment is stored, but not your last changes: ${reason}`,
      );
      busyRef.current = false;
      setBusy(false);
    }
  }

  const payeeListId = `${uid}-payees`;
  return (
    <>
      <Dialog
        open
        title="New payment"
        onClose={requestClose}
        className="edit-transaction-dialog"
        footer={
          <>
            <Button onClick={requestClose} disabled={busy}>
              Cancel
            </Button>
            <Button variant="primary" disabled={busy || data === null} onClick={() => void save()}>
              Save payment
            </Button>
          </>
        }
      >
        <form
          ref={formRef}
          className="entity-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          {formError !== null && <InlineAlert tone="error">{formError}</InlineAlert>}
          {data !== null && (
            <>
              <Field label="Payee" error={errors.payee}>
                <TextInput
                  value={form.payee}
                  list={payeeListId}
                  autoComplete="off"
                  onChange={(e) => onPayeeChange(e.currentTarget.value)}
                />
              </Field>
              <datalist id={payeeListId}>
                {data.payees
                  .filter((p) => !p.archived)
                  .map((p) => (
                    <option key={p.id} value={p.name} />
                  ))}
              </datalist>
              <Field label="Account" error={errors.account}>
                <Select
                  value={form.accountId}
                  onChange={(e) => {
                    picked.current.account = true;
                    set({ accountId: e.currentTarget.value });
                  }}
                >
                  <option value="">Select account</option>
                  {accountOptions.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Category">
                <Select
                  value={form.categoryId}
                  onChange={(e) => {
                    picked.current.category = true;
                    set({ categoryId: e.currentTarget.value });
                  }}
                >
                  <option value="">(none)</option>
                  {data.categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Date" error={errors.date}>
                <DateInput value={form.date} onChange={(value) => set({ date: value })} />
              </Field>
              <Field label="Amount" error={errors.amount}>
                <TextInput
                  inputMode="decimal"
                  placeholder="0.00"
                  value={form.amount}
                  autoComplete="off"
                  onChange={(e) => set({ amount: e.currentTarget.value })}
                />
              </Field>
              <Field label="Memo">
                <TextInput
                  value={form.memo}
                  autoComplete="off"
                  onChange={(e) => set({ memo: e.currentTarget.value })}
                />
              </Field>
              {showCheck && (
                <Field label="Check number" error={errors.check}>
                  <TextInput
                    value={form.check}
                    autoComplete="off"
                    onChange={(e) => set({ check: e.currentTarget.value })}
                  />
                </Field>
              )}
            </>
          )}
          <button type="submit" hidden aria-hidden="true" tabIndex={-1} />
        </form>
      </Dialog>
      <ConfirmDialog
        open={confirmClose}
        title="Discard changes?"
        message={
          formError?.startsWith("The payment is stored")
            ? "The payment is stored. Your last changes are not."
            : "This payment has not been saved."
        }
        confirmLabel="Discard"
        tone="danger"
        onConfirm={() => {
          setConfirmClose(false);
          if (done.current.paymentId !== undefined) onSaved(done.current.paymentId);
          else onClose();
        }}
        onCancel={() => setConfirmClose(false)}
      />
    </>
  );
}
