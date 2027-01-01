/** The cells of a workbook that did not parse: fix and reparse them, or skip them. */
import { useState } from "react";
import { normalizePayeeLabel, parsePaymentCells, type Repositories } from "../../core";
import { annotateMatchedRows } from "./duplicates";
import { toUiErrorMessage, type UnparsedReviewCell } from "./model";
import { MISSING_PAYEE_ERROR, reviewRowOf } from "./parse-workbook";
import type { ImportRows } from "./use-import-rows";

export function useUnparsedCells(
  repos: Repositories,
  rows: ImportRows,
  setError: (message: string | null) => void,
) {
  const [unparsedCells, setUnparsedCells] = useState<UnparsedReviewCell[]>([]);

  const patchCell = (id: string, patch: Partial<UnparsedReviewCell>) =>
    setUnparsedCells((current) =>
      current.map((cell) => (cell.id === id ? { ...cell, ...patch } : cell)),
    );

  function markSkipUnparsed(id: string) {
    patchCell(id, { state: "skipped", error: null });
  }

  function editUnparsed(id: string, value: string) {
    patchCell(id, { edited_text: value, error: null });
  }

  async function reparseUnparsed(id: string) {
    const target = unparsedCells.find((cell) => cell.id === id);
    if (!target) return;

    if (target.payee_label.trim().length === 0) {
      patchCell(id, { error: MISSING_PAYEE_ERROR });
      return;
    }

    const parsed = parsePaymentCells([
      { sheet: target.sheet, row: target.row, col: target.col, text: target.edited_text },
    ]);

    if (parsed.unparsed.length > 0) {
      patchCell(id, { error: "Still unparsed. Use MM/DD $amount or skip." });
      return;
    }

    const normalized = normalizePayeeLabel(target.payee_label);
    const insertedRows = parsed.parsed.map((record) => reviewRowOf(record, normalized, ":fixed"));

    setError(null);
    try {
      const matched = await rows.matchParsedRows(insertedRows);
      const before = rows.rowsRef.current;
      const allMatches = new Map([...rows.matching.current.matches, ...matched.matches]);
      const annotated = await annotateMatchedRows(
        repos,
        [...before, ...matched.rows],
        matched.payees,
        allMatches,
      );
      rows.setMatching(matched.payees, allMatches);
      rows.setAccounts(matched.accounts);
      rows.takeDedup(before, annotated.slice(0, before.length));
      const added = annotated
        .slice(before.length)
        .filter((row) => !rows.rowsRef.current.some((existing) => existing.id === row.id));
      rows.markChecked(added);
      rows.updateRows((current) => [...current, ...added]);
    } catch (e) {
      setError(toUiErrorMessage(e));
      return;
    }

    patchCell(id, { state: "fixed", error: null });
  }

  return { unparsedCells, setUnparsedCells, markSkipUnparsed, editUnparsed, reparseUnparsed };
}
