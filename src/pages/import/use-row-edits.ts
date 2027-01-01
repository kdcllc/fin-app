/** Edits of single review rows: fields, payee, category, and copying them to similar rows. */
import { useState, type MutableRefObject } from "react";
import type { ImportReviewRow } from "../../core";
import type { ComboboxOption } from "../../components";
import { resolvePayeeName } from "./duplicates";
import type { ImportRows } from "./use-import-rows";

export function useRowEdits(data: ImportRows, commitWaits: MutableRefObject<boolean>) {
  const { rows, payees, updateRows, finishEdit } = data;
  /** Rows whose category the user set. */
  const [categorySetIds, setCategorySetIds] = useState<ReadonlySet<string>>(new Set());
  /** Search text in one category field while the user types. */
  const [categoryDraft, setCategoryDraft] = useState<{ id: string; text: string } | null>(null);

  /** A commit works on the rows as shown, so they do not change from the click until it is done. */
  function patchRow(id: string, patch: Partial<ImportReviewRow>) {
    if (commitWaits.current) return;
    updateRows((current) =>
      current.map((row) => {
        if (row.id !== id) return row;
        return { ...row, ...patch };
      }),
    );
  }

  function setPayee(id: string, name: string) {
    patchRow(id, { payee_name: name, payee_set_by_user: true });
  }

  function leavePayee(id: string) {
    updateRows((current) =>
      current.map((row) => {
        if (row.id !== id || row.payee_set_by_user !== true) return row;
        const name = resolvePayeeName(row.payee_name, payees);
        return name === row.payee_name ? row : { ...row, payee_name: name };
      }),
    );
    finishEdit();
  }

  function setCategory(id: string, option: ComboboxOption | null) {
    patchRow(id, { category_id: option?.id ?? null, category_name: option?.label ?? null });
    setCategorySetIds((current) => new Set(current).add(id));
    setCategoryDraft(null);
  }

  /** Copy the fields the user set on this row to rows of the same workbook name where they are not set. */
  function applyToSimilar(id: string) {
    const source = rows.find((row) => row.id === id);
    if (source?.source_payee_label == null) return;
    const withPayee = source.payee_set_by_user === true && source.payee_name.trim() !== "";
    const withCategory = categorySetIds.has(id);
    const similar = (row: ImportReviewRow) => row.source_payee_label === source.source_payee_label;
    updateRows((current) =>
      current.map((row) => {
        if (row.id === id || !similar(row)) return row;
        const next = { ...row };
        if (withPayee && row.payee_set_by_user !== true) {
          next.payee_name = source.payee_name;
          next.payee_set_by_user = true;
        }
        if (withCategory && !categorySetIds.has(row.id)) {
          next.category_id = source.category_id;
          next.category_name = source.category_name;
        }
        return next;
      }),
    );
    finishEdit();
    if (withCategory) {
      setCategorySetIds(
        (current) => new Set([...current, ...rows.filter(similar).map((row) => row.id)]),
      );
    }
  }

  return {
    categorySetIds,
    setCategorySetIds,
    categoryDraft,
    setCategoryDraft,
    patchRow,
    setPayee,
    leavePayee,
    setCategory,
    applyToSimilar,
  };
}
