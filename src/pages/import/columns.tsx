/** Column definitions of the workbook Import page tables. Pure: the page passes what they act on. */
import { X } from "lucide-react";
import type { ImportReviewRow, Payee, PayeeMatch } from "../../core";
import {
  Button,
  Combobox,
  DateInput,
  IconButton,
  Select,
  TextInput,
  type ComboboxOption,
  type DataTableColumn,
} from "../../components";
import { formatCents, parseCurrencyToCents } from "../../ui-format";
import { willBeSkipped } from "./categories";
import { nameKey, resolvePayeeName } from "./duplicates";
import { rowCoordLabel, unparsedCoordLabel, type UnparsedReviewCell } from "./model";
import type { ReviewOptions } from "./use-review-options";

export interface UnparsedColumnsContext {
  editUnparsed: (id: string, value: string) => void;
  reparseUnparsed: (id: string) => Promise<void>;
  markSkipUnparsed: (id: string) => void;
}

export function unparsedColumnsOf({
  editUnparsed,
  reparseUnparsed,
  markSkipUnparsed,
}: UnparsedColumnsContext): Array<DataTableColumn<UnparsedReviewCell>> {
  return [
    { id: "source", header: "Source", cell: (cell) => unparsedCoordLabel(cell), width: "md" },
    { id: "payee", header: "Payee label", cell: (cell) => cell.payee_label, width: "md" },
    { id: "raw", header: "Raw text", cell: (cell) => cell.raw_text, width: "md" },
    {
      id: "fix",
      header: "Fix",
      width: "lg",
      cell: (cell) => (
        <>
          <TextInput
            aria-label={`Fix for ${unparsedCoordLabel(cell)}`}
            value={cell.edited_text}
            disabled={cell.state !== "pending"}
            onChange={(e) => editUnparsed(cell.id, e.currentTarget.value)}
          />
          {cell.error && <div className="import-cell-error">{cell.error}</div>}
        </>
      ),
    },
    {
      id: "status",
      header: "Status",
      width: "sm",
      cell: (cell) => (
        <>
          <span className="import-flag">Unparsed</span> {cell.state}
        </>
      ),
    },
    {
      id: "actions",
      header: "Actions",
      width: "md",
      cell: (cell) => (
        <div className="import-row-actions">
          <Button
            size="sm"
            disabled={cell.state !== "pending"}
            aria-label={`Reparse ${unparsedCoordLabel(cell)}`}
            onClick={() => void reparseUnparsed(cell.id)}
          >
            Reparse
          </Button>
          <Button
            size="sm"
            disabled={cell.state !== "pending"}
            aria-label={`Skip cell ${unparsedCoordLabel(cell)}`}
            onClick={() => markSkipUnparsed(cell.id)}
          >
            Skip cell
          </Button>
        </div>
      ),
    },
  ];
}

export interface RowColumnsContext {
  /** Prefix of the ids that tie each hint to its field. */
  hintId: string;
  /** The commit works on the rows as shown, so they cannot change until it is done. */
  rowsLocked: boolean;
  options: ReviewOptions;
  payees: Payee[];
  payeeMatches: ReadonlyMap<string, PayeeMatch>;
  categoryDraft: { id: string; text: string } | null;
  setCategoryDraft: (draft: { id: string; text: string } | null) => void;
  patchRow: (id: string, patch: Partial<ImportReviewRow>) => void;
  setPayee: (id: string, name: string) => void;
  leavePayee: (id: string) => void;
  setCategory: (id: string, option: ComboboxOption | null) => void;
  applyToSimilar: (id: string) => void;
  finishEdit: () => void;
}

export function rowColumnsOf({
  hintId,
  rowsLocked,
  options,
  payees,
  payeeMatches,
  categoryDraft,
  setCategoryDraft,
  patchRow,
  setPayee,
  leavePayee,
  setCategory,
  applyToSimilar,
  finishEdit,
}: RowColumnsContext): Array<DataTableColumn<ImportReviewRow>> {
  const {
    payeeKeys,
    payeeOptions,
    allCategoryOptions,
    categoryOptionById,
    categoryOptionsFor,
    categoryStates,
    similarCounts,
  } = options;

  /** How the payee was set; an exact match says nothing. */
  function payeeStatus(row: ImportReviewRow): string | null {
    if (row.payee_name.trim() === "") return null;
    if (!payeeKeys.has(nameKey(row.payee_name))) return "New payee";
    if (row.payee_set_by_user === true || row.source_payee_label == null) return null;
    const kind = payeeMatches.get(row.source_payee_label)?.kind;
    return kind === "strong" ? "Matched" : kind === "remembered" ? "Remembered" : null;
  }

  return [
    { id: "source", header: "Source", cell: (row) => rowCoordLabel(row), width: "md" },
    {
      id: "payee",
      header: "Payee",
      width: "lg",
      cell: (row) => {
        const source = row.source_payee_label ?? null;
        const describedBy = `${hintId}-payee-${row.id}`;
        const similar = similarCounts.get(row.id) ?? 0;
        const status = payeeStatus(row);
        const applyText = `Apply to ${similar} similar ${similar === 1 ? "row" : "rows"}`;
        return (
          <div className="import-picker" onBlur={() => leavePayee(row.id)}>
            <Combobox
              label={`Payee for ${rowCoordLabel(row)}`}
              value={row.payee_name}
              onChange={(text) => setPayee(row.id, text)}
              onSelect={finishEdit}
              onCreate={(text) => {
                setPayee(row.id, resolvePayeeName(text, payees));
                finishEdit();
              }}
              searchGroups={false}
              disabled={rowsLocked}
              options={
                (source === null ? undefined : payeeOptions.byLabel.get(source)) ?? payeeOptions.all
              }
              describedBy={describedBy}
              title={row.payee_name}
            />
            <div id={describedBy} className="import-hint">
              {status !== null && <span className="import-tag">{status}</span>}
              {source !== null && source !== row.payee_name && (
                <span>{`From workbook: ${source}`}</span>
              )}
            </div>
            {similar > 0 && (
              <Button
                size="sm"
                disabled={rowsLocked}
                aria-label={`${applyText} for ${rowCoordLabel(row)}`}
                onClick={() => applyToSimilar(row.id)}
              >
                {applyText}
              </Button>
            )}
          </div>
        );
      },
    },
    {
      id: "account",
      header: "Account",
      width: "md",
      cell: (row) => (
        <TextInput
          aria-label={`Account for ${rowCoordLabel(row)}`}
          value={row.account_name}
          disabled={rowsLocked}
          onChange={(e) => patchRow(row.id, { account_name: e.currentTarget.value })}
          onBlur={finishEdit}
        />
      ),
    },
    {
      id: "category",
      header: "Category",
      width: "lg",
      cell: (row) => {
        const committed = row.category_name ?? "";
        const describedBy = `${hintId}-category-${row.id}`;
        const state = categoryStates.get(row.id) ?? "ok";
        const problem =
          (state === "ambiguous" || state === "own-account") && !willBeSkipped(row) ? state : null;
        const chosen =
          row.category_id == null ? undefined : categoryOptionById.get(row.category_id);
        return (
          <div className="import-picker">
            <div className="import-picker__row">
              <Combobox
                mode="select"
                disabled={rowsLocked}
                label={`Category for ${rowCoordLabel(row)}`}
                value={categoryDraft?.id === row.id ? categoryDraft.text : committed}
                onChange={(text) =>
                  setCategoryDraft(text === committed ? null : { id: row.id, text })
                }
                onSelect={(option) => setCategory(row.id, option)}
                options={categoryOptionsFor.get(row.account_name) ?? allCategoryOptions}
                selectedId={row.category_id ?? null}
                invalid={problem !== null}
                describedBy={describedBy}
                emptyText="No matching category"
                title={committed}
              />
              {row.category_name !== null && (
                <IconButton
                  size="sm"
                  label={`Clear category for ${rowCoordLabel(row)}`}
                  icon={<X size={14} />}
                  disabled={rowsLocked}
                  onClick={(e) => {
                    // The button goes away, so keep the focus in this cell.
                    e.currentTarget.parentElement?.querySelector("input")?.focus();
                    setCategory(row.id, null);
                  }}
                />
              )}
            </div>
            <div id={describedBy} className="import-hint">
              {state === "new" && <span className="import-tag">New category</span>}
              {problem === "ambiguous" && (
                <span className="import-cell-error">
                  Several categories have this name. Choose one.
                </span>
              )}
              {problem === "own-account" && (
                <span className="import-cell-error">
                  This is the row’s own account. Choose another.
                </span>
              )}
              {chosen !== undefined && state === "ok" && <span>{chosen.hint ?? chosen.group}</span>}
            </div>
          </div>
        );
      },
    },
    {
      id: "date",
      header: "Date",
      width: "md",
      cell: (row) => (
        <div onBlur={finishEdit}>
          <DateInput
            aria-label={`Date for ${rowCoordLabel(row)}`}
            value={row.date}
            disabled={rowsLocked}
            onChange={(iso) => {
              patchRow(row.id, { date: iso });
              // A date from the calendar is a finished edit; an emptied field is not.
              if (iso !== "") finishEdit();
            }}
          />
        </div>
      ),
    },
    {
      id: "amount",
      header: "Amount",
      width: "sm",
      align: "end",
      cell: (row) => (
        <TextInput
          className="import-amount-input"
          inputMode="decimal"
          aria-label={`Amount for ${rowCoordLabel(row)}`}
          value={formatCents(row.amount_cents, { currency: false })}
          disabled={rowsLocked}
          onChange={(e) => {
            const parsed = parseCurrencyToCents(e.currentTarget.value.trim().replace(/^\+/, ""));
            if (parsed !== null) {
              patchRow(row.id, { amount_cents: parsed });
            }
          }}
          onBlur={finishEdit}
        />
      ),
    },
    {
      id: "dedup",
      header: "Duplicate review",
      width: "lg",
      cell: (row) => {
        if (row.dedup.kind === "new") return <span>new</span>;
        if (row.dedup.kind === "exact_duplicate") return <span>exact duplicate (auto-skip)</span>;
        const matchCount = row.dedup.match_count;
        return (
          <div className="import-dedup">
            <span className="import-flag">Possible duplicate</span>
            <span>{matchCount} similar row(s)</span>
            <Select
              aria-label={`Duplicate decision for ${rowCoordLabel(row)}`}
              value={row.dedup.decision ?? ""}
              disabled={rowsLocked}
              onChange={(e) => {
                const decision = e.currentTarget.value;
                patchRow(row.id, {
                  dedup: {
                    kind: "potential_duplicate",
                    match_count: matchCount,
                    decision: decision === "keep" || decision === "skip" ? decision : null,
                  },
                });
              }}
            >
              <option value="">choose…</option>
              <option value="keep">keep row</option>
              <option value="skip">skip row</option>
            </Select>
          </div>
        );
      },
    },
  ];
}
