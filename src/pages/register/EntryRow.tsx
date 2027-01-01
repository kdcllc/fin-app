/**
 * The Register's editable rows: the blank entry row and the inline edit row. Each renders one
 * grid row (Date, Description, Memo, Transfer, R, two amounts), plus split sub-rows, an
 * imbalance indicator and an inline error row when the split view or an error is active.
 */
import { useId, type FocusEvent, type KeyboardEvent, type Ref } from "react";
import {
  Button,
  Combobox,
  DateInput,
  InlineAlert,
  Money,
  TextInput,
  type ComboboxOption,
} from "../../components";
import { SPLIT_COUNTERPART_LABEL } from "../../core";
import { newKey, type Draft, type EntryError, type SplitDraft } from "./draft";
import type { AmountColumns } from "./helpers";

export interface EntryRowProps {
  /** Prefix of every accessible label: "New" for the blank row, "Edit" for inline edit. */
  prefix: "New" | "Edit";
  draft: Draft;
  error: EntryError | null;
  columns: AmountColumns;
  /** True when the register shows the Check # column (bank and savings accounts). */
  showCheck?: boolean;
  payeeOptions: ComboboxOption[];
  transferOptions: ComboboxOption[];
  splitOptions: ComboboxOption[];
  /** Full path of the account a field's text stands for, shown as the field's title. */
  pathOfText?: (text: string) => string | undefined;
  placement: "up" | "down";
  imbalanceCents: number;
  imbalanceInvalid: boolean;
  /** Id put on the imbalance status so the Enter button can point at it. */
  imbalanceId?: string;
  dateRef?: Ref<HTMLInputElement>;
  autoFocus?: boolean;
  onChange: (patch: Partial<Draft>) => void;
  onSplitChange: (key: number, patch: Partial<SplitDraft>) => void;
  onRemoveSplit: (key: number) => void;
  onKeyDown: (event: KeyboardEvent<HTMLTableRowElement>) => void;
  onFocus?: (event: FocusEvent<HTMLTableRowElement>) => void;
  /** Reconciled mode: opens the un-reconcile confirmation (absent when not offered). */
  onUnreconcile?: () => void;
  /** Offered with the error row when the transaction changed elsewhere: rebuilds the row. */
  onReload?: () => void;
}

/** Hint shown while a reconciled transaction is edited. */
export const RECONCILED_HINT = "Reconciled — only the category, payee and memo can change.";
/** The same hint for a register that shows the Check # column. */
export const RECONCILED_HINT_WITH_CHECK =
  "Reconciled — only the category, payee, memo and check number can change.";

function emptySplit(key: number): SplitDraft {
  return { key, accountText: "", debit: "", credit: "", memo: "", reconcileState: "n" };
}

export function EntryRow({
  prefix,
  draft,
  error,
  columns,
  showCheck = false,
  payeeOptions,
  transferOptions,
  splitOptions,
  pathOfText,
  placement,
  imbalanceCents,
  imbalanceInvalid,
  imbalanceId,
  dateRef,
  autoFocus,
  onChange,
  onSplitChange,
  onRemoveSplit,
  onKeyDown,
  onFocus,
  onUnreconcile,
  onReload,
}: EntryRowProps) {
  const errorId = useId();
  const hintId = useId();
  const noteId = useId();
  const locked = draft.reconciled;
  /** What a locked field is described by: the hint, and the "other account" note when shown. */
  const hintRefs = onUnreconcile === undefined ? `${hintId} ${noteId}` : hintId;
  const lockedDescribedBy = (field: string) => {
    const ids = [invalid(field) ? errorId : undefined, locked ? hintRefs : undefined].filter(
      Boolean,
    );
    return ids.length > 0 ? ids.join(" ") : undefined;
  };
  const first = columns.first.toLowerCase();
  const second = columns.second.toLowerCase();
  const invalid = (field: string) => error !== null && error.field === field;
  const describedBy = (field: string) => (invalid(field) ? errorId : undefined);
  const splitLines = [...draft.splits, emptySplit(draft.ghostKey)];
  const editing = draft.transactionId !== null;
  const span = showCheck ? 9 : 8;

  function changeSplit(key: number, patch: Partial<SplitDraft>) {
    if (key === draft.ghostKey) {
      onChange({
        splits: [...draft.splits, { ...emptySplit(key), ...patch }],
        ghostKey: newKey(),
      });
    } else {
      onSplitChange(key, patch);
    }
  }

  return (
    <>
      <tr
        role="row"
        className="register-row register-entry"
        data-entry-row={editing ? "edit" : "new"}
        data-transaction-id={draft.transactionId ?? undefined}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
      >
        <td role="gridcell">
          <DateInput
            ref={dateRef}
            aria-label={`${prefix} date`}
            aria-invalid={invalid("date") ? true : undefined}
            aria-describedby={lockedDescribedBy("date")}
            disabled={locked}
            autoFocus={autoFocus && !locked}
            value={draft.date}
            onChange={(iso) => onChange({ date: iso })}
          />
        </td>
        {showCheck && (
          <td role="gridcell">
            <TextInput
              aria-label={`${prefix} check number`}
              aria-invalid={invalid("check") ? true : undefined}
              aria-describedby={describedBy("check")}
              value={draft.checkNumber}
              onChange={(e) => onChange({ checkNumber: e.target.value })}
            />
          </td>
        )}
        <td role="gridcell">
          <Combobox
            label={`${prefix} description`}
            value={draft.payeeText}
            options={payeeOptions}
            placement={placement}
            autoFocus={autoFocus && locked}
            onChange={(text) => onChange({ payeeText: text })}
          />
        </td>
        <td role="gridcell">
          <TextInput
            aria-label={`${prefix} memo`}
            value={draft.memo}
            onChange={(e) => onChange({ memo: e.target.value })}
          />
        </td>
        <td role="gridcell">
          {draft.splitView ? (
            <span className="register-entry__split-label">{SPLIT_COUNTERPART_LABEL}</span>
          ) : locked && draft.otherState === "y" ? (
            <TextInput
              aria-label={`${prefix} transfer`}
              aria-describedby={hintRefs}
              disabled
              value={draft.transferText}
              readOnly
            />
          ) : (
            <Combobox
              label={`${prefix} transfer`}
              value={draft.transferText}
              options={transferOptions}
              title={pathOfText?.(draft.transferText)}
              placement={placement}
              invalid={invalid("transfer")}
              describedBy={describedBy("transfer")}
              onChange={(text) => onChange({ transferText: text })}
            />
          )}
        </td>
        <td role="gridcell" className="register-r">
          {editing ? <span className="register-entry__state">{draft.currentState}</span> : null}
        </td>
        <td role="gridcell" className="register-amount">
          {draft.splitView ? null : (
            <TextInput
              inputMode="decimal"
              aria-label={`${prefix} ${first}`}
              aria-invalid={invalid("amount") ? true : undefined}
              aria-describedby={lockedDescribedBy("amount")}
              disabled={locked}
              value={draft.debit}
              onChange={(e) => onChange({ debit: e.target.value })}
            />
          )}
        </td>
        <td role="gridcell" className="register-amount">
          {draft.splitView ? null : (
            <TextInput
              inputMode="decimal"
              aria-label={`${prefix} ${second}`}
              aria-invalid={invalid("amount") ? true : undefined}
              aria-describedby={lockedDescribedBy("amount")}
              disabled={locked}
              value={draft.credit}
              onChange={(e) => onChange({ credit: e.target.value })}
            />
          )}
        </td>
        <td role="gridcell" />
      </tr>
      {locked && (
        <tr
          role="row"
          className="register-entry register-entry--hint"
          onKeyDown={onKeyDown}
          onFocus={onFocus}
        >
          <td role="gridcell" colSpan={span}>
            <div className="register-entry__hint">
              <span id={hintId}>{showCheck ? RECONCILED_HINT_WITH_CHECK : RECONCILED_HINT}</span>
              {onUnreconcile !== undefined ? (
                <Button size="sm" onClick={onUnreconcile}>
                  Need to change the amount or date? Un-reconcile
                </Button>
              ) : (
                <span id={noteId} className="register-entry__hint-note">
                  Reconciled in another account — un-reconcile it there to change the amount or
                  date.
                </span>
              )}
            </div>
          </td>
        </tr>
      )}
      {draft.splitView &&
        splitLines.map((split, index) => {
          const isGhost = split.key === draft.ghostKey;
          const label = `${prefix} split ${index + 1}`;
          const accountBad = invalid("split-account") && error?.splitKey === split.key;
          const amountBad = invalid("split-amount") && error?.splitKey === split.key;
          return (
            <tr
              key={split.key}
              role="row"
              className="register-row register-entry register-entry--split"
              onKeyDown={onKeyDown}
              onFocus={onFocus}
            >
              <td role="gridcell" />
              {showCheck && <td role="gridcell" />}
              <td role="gridcell" />
              <td role="gridcell">
                <TextInput
                  aria-label={`${label} memo`}
                  value={split.memo}
                  onChange={(e) => changeSplit(split.key, { memo: e.target.value })}
                />
              </td>
              <td role="gridcell">
                {locked && (split.reconcileState === "y" || isGhost) ? (
                  <TextInput
                    aria-label={`${label} account`}
                    aria-describedby={hintRefs}
                    disabled
                    readOnly
                    value={split.accountText}
                  />
                ) : (
                  <Combobox
                    label={`${label} account`}
                    value={split.accountText}
                    options={splitOptions}
                    title={pathOfText?.(split.accountText)}
                    placement={placement}
                    invalid={accountBad}
                    describedBy={accountBad ? errorId : undefined}
                    onChange={(text) => changeSplit(split.key, { accountText: text })}
                  />
                )}
              </td>
              <td role="gridcell" className="register-r">
                {isGhost ? null : (
                  <span
                    className="register-entry__state"
                    aria-label={`${label} reconcile state ${split.reconcileState}`}
                  >
                    {split.reconcileState}
                  </span>
                )}
              </td>
              <td role="gridcell" className="register-amount">
                <TextInput
                  inputMode="decimal"
                  aria-label={`${label} ${first}`}
                  aria-invalid={amountBad ? true : undefined}
                  aria-describedby={
                    [amountBad ? errorId : undefined, locked ? hintRefs : undefined]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                  disabled={locked}
                  value={split.debit}
                  onChange={(e) => changeSplit(split.key, { debit: e.target.value })}
                />
              </td>
              <td role="gridcell" className="register-amount">
                <TextInput
                  inputMode="decimal"
                  aria-label={`${label} ${second}`}
                  aria-invalid={amountBad ? true : undefined}
                  aria-describedby={
                    [amountBad ? errorId : undefined, locked ? hintRefs : undefined]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                  disabled={locked}
                  value={split.credit}
                  onChange={(e) => changeSplit(split.key, { credit: e.target.value })}
                />
              </td>
              <td role="gridcell">
                {isGhost ? null : (
                  <Button
                    size="sm"
                    aria-label={`Remove ${label}`}
                    disabled={locked || draft.splits.length <= 2}
                    onClick={() => onRemoveSplit(split.key)}
                  >
                    Remove
                  </Button>
                )}
              </td>
            </tr>
          );
        })}
      {draft.splitView && (
        <tr role="row" className="register-entry register-entry--imbalance">
          <td role="gridcell" colSpan={span}>
            <div id={imbalanceId} role="status" data-testid={`imbalance-${prefix.toLowerCase()}`}>
              {imbalanceInvalid ? (
                "Imbalance cannot be computed: enter every amount as a dollar amount such as 12.34, in one column per split."
              ) : (
                <>
                  Imbalance: <Money cents={imbalanceCents} />
                  {imbalanceCents === 0
                    ? " — balanced, ready to save."
                    : " — the splits must balance before you can save."}
                </>
              )}
            </div>
          </td>
        </tr>
      )}
      {error !== null && (
        <tr role="row" className="register-entry register-entry--error">
          <td role="gridcell" colSpan={span}>
            <div id={errorId}>
              <InlineAlert tone="error">{error.message}</InlineAlert>
              {onReload !== undefined && (
                <Button size="sm" onClick={onReload}>
                  Reload
                </Button>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
