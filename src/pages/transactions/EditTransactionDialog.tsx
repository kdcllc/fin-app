/**
 * Edit one transaction in a dialog: payee, date, amount, account, category, memo, check number,
 * and the lines of a split payment. The rules are the Register's: `draft.ts` builds and validates
 * the draft and core `updateTransaction` stores it. Mount it only while it is shown.
 */
import { useEffect, useId, useMemo, useState } from "react";
import {
  ActionReason,
  Button,
  ConfirmDialog,
  Dialog,
  Field,
  InlineAlert,
  Select,
  TextInput,
} from "../../components";
import {
  getTransaction,
  updateTransaction,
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
  transactionId: number;
  /** Called after the transaction was stored. */
  onSaved: (transactionId: number) => void;
  onClose: () => void;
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

export function EditTransactionDialog({
  repos,
  transactionId,
  onSaved,
  onClose,
}: EditTransactionDialogProps) {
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
      } catch (e) {
        if (!cancelled) setError({ field: null, message: toUiErrorMessage(e) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, transactionId]);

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
    if (loaded === null || draft === null || busy) return;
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
    });
    if (!result.ok) {
      setError({ field: result.field, message: result.message });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { tx, payees } = loaded;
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
      const stored = await updateTransaction(repos.ledger, transactionId, {
        date: result.date,
        payee_id,
        memo: result.memo,
        ...(result.checkNumber !== undefined ? { check_number: result.checkNumber } : {}),
        splits: result.splits,
      });
      if (stored === null) {
        setError({ field: null, message: "That transaction no longer exists." });
        setBusy(false);
        return;
      }
      onSaved(transactionId);
    } catch (e) {
      setError({ field: null, message: toUiErrorMessage(e) });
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
          className="entity-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          {error !== null && !FIELD_ERRORS.includes(error.field) && (
            <InlineAlert tone="error">{error.message}</InlineAlert>
          )}
          {locked && (
            <ActionReason id={`${uid}-locked`}>
              {showCheck ? RECONCILED_HINT_WITH_CHECK : RECONCILED_HINT}
            </ActionReason>
          )}
          {draft !== null && loaded !== null && (
            <>
              <Field label="Date" error={bad("date") ? error?.message : undefined}>
                <TextInput
                  value={draft.date}
                  placeholder="YYYY-MM-DD"
                  disabled={locked}
                  autoComplete="off"
                  onChange={(e) => update({ date: e.currentTarget.value })}
                />
              </Field>
              <Field label="Payee">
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
