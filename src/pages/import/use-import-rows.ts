/**
 * The rows of the workbook Import page with their duplicate check, the payee matches and the
 * account list. One duplicate check runs at a time; an edit that changes what the check depends
 * on asks for another pass, and a commit waits until the newest rows are checked.
 */
import { useRef, useState } from "react";
import {
  matchImportPayees,
  type ImportReviewRow,
  type LedgerAccount,
  type Payee,
  type PayeeMatch,
  type Repositories,
} from "../../core";
import { categoriesNamed } from "./categories";
import { annotateMatchedRows, dedupKey, resolvePayeeName } from "./duplicates";
import { toUiErrorMessage } from "./model";

export function useImportRows(repos: Repositories) {
  const [rows, setRows] = useState<ImportReviewRow[]>([]);
  /** The newest rows, also between renders; change them with `updateRows` only. */
  const rowsRef = useRef<ImportReviewRow[]>([]);
  /** `dedupKey` of each row when its duplicate state was last worked out, by row id. */
  const checkedKeys = useRef(new Map<string, string>());
  /** The running duplicate check; `again` asks it for one more pass over the newest rows. */
  const runningCheck = useRef<{ again: boolean; result: Promise<boolean> } | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [payees, setPayees] = useState<Payee[]>([]);
  const [accounts, setAccounts] = useState<LedgerAccount[]>([]);
  /** How each workbook name was matched. */
  const [payeeMatches, setPayeeMatches] = useState<ReadonlyMap<string, PayeeMatch>>(new Map());
  /** The newest payees and matches, for checks that started in an earlier render. */
  const matching = useRef<{ payees: Payee[]; matches: ReadonlyMap<string, PayeeMatch> }>({
    payees: [],
    matches: new Map(),
  });

  function updateRows(change: (current: ImportReviewRow[]) => ImportReviewRow[]) {
    rowsRef.current = change(rowsRef.current);
    setRows(rowsRef.current);
  }

  function markChecked(checked: ImportReviewRow[]) {
    for (const row of checked) checkedKeys.current.set(row.id, dedupKey(row));
  }

  function setMatching(nextPayees: Payee[], matches: ReadonlyMap<string, PayeeMatch>) {
    matching.current = { payees: nextPayees, matches };
    setPayees(nextPayees);
    setPayeeMatches(matches);
  }

  async function loadLists(): Promise<{ payees: Payee[]; accounts: LedgerAccount[] }> {
    const [payeeList, accountList] = await Promise.all([
      repos.payees.list({ includeArchived: true }),
      repos.ledger.listAccounts(),
    ]);
    return { payees: payeeList, accounts: accountList };
  }

  /** Put the matched payee and the one category of that name on freshly parsed rows. */
  async function matchParsedRows(parsedRows: ImportReviewRow[]) {
    const names = [...new Set(parsedRows.map((row) => row.payee_name))];
    const [found, lists] = await Promise.all([matchImportPayees(repos, names), loadLists()]);
    const matches = new Map(names.map((name, i) => [name, found[i]]));
    const matched = parsedRows.map((row): ImportReviewRow => {
      const usable =
        row.category_name === null ? [] : categoriesNamed(row.category_name, lists.accounts).open;
      return {
        ...row,
        payee_name: matches.get(row.payee_name)?.name ?? row.payee_name,
        source_payee_label: row.payee_name,
        ...(usable.length === 1
          ? { category_id: usable[0].id, category_name: usable[0].name }
          : undefined),
      };
    });
    return { ...lists, matches, rows: matched };
  }

  /**
   * Take new duplicate states only for rows whose checked fields are still the same. Everything
   * else, the decision included, stays as it is in the newest row.
   */
  function takeDedup(checked: ImportReviewRow[], annotated: ImportReviewRow[]) {
    const results = new Map(
      checked.map((row, i) => [row.id, { key: dedupKey(row), dedup: annotated[i].dedup }]),
    );
    updateRows((current) =>
      current.map((row) => {
        const result = results.get(row.id);
        if (result === undefined || result.key !== dedupKey(row)) return row;
        checkedKeys.current.set(row.id, result.key);
        const { dedup } = result;
        if (dedup.kind !== "potential_duplicate") return { ...row, dedup };
        const decision = row.dedup.kind === "potential_duplicate" ? row.dedup.decision : null;
        return { ...row, dedup: { ...dedup, decision } };
      }),
    );
  }

  const hasUncheckedRows = () =>
    rowsRef.current.some((row) => checkedKeys.current.get(row.id) !== dedupKey(row));

  async function runCheck(run: { again: boolean }): Promise<boolean> {
    let failure: string | null;
    setChecking(true);
    do {
      run.again = false;
      failure = null;
      const checked = rowsRef.current;
      const { payees: known, matches } = matching.current;
      try {
        // A typed name means the payee the commit will send it to.
        const named = checked.map((row) => ({
          ...row,
          payee_name: resolvePayeeName(row.payee_name, known),
        }));
        takeDedup(checked, await annotateMatchedRows(repos, named, known, matches));
      } catch (e) {
        failure = toUiErrorMessage(e);
      }
    } while (run.again);
    runningCheck.current = null;
    setChecking(false);
    setCheckError(failure);
    return failure === null;
  }

  /** Check every row again; one check runs at a time. Resolves to false when it failed. */
  function checkDuplicates(): Promise<boolean> {
    if (runningCheck.current !== null) {
      runningCheck.current.again = true;
      return runningCheck.current.result;
    }
    const run = { again: false, result: Promise.resolve(true) };
    runningCheck.current = run;
    run.result = runCheck(run);
    return run.result;
  }

  /** An edit is finished: check again if it changed what the check depends on. */
  function finishEdit() {
    if (hasUncheckedRows()) void checkDuplicates();
  }

  /** Wait until the newest rows are checked; false when the check failed. */
  async function settleDuplicates(): Promise<boolean> {
    while (runningCheck.current !== null || hasUncheckedRows()) {
      if (!(await (runningCheck.current?.result ?? checkDuplicates()))) return false;
    }
    return true;
  }

  return {
    rows,
    rowsRef,
    checkedKeys,
    checking,
    checkError,
    setCheckError,
    payees,
    accounts,
    setAccounts,
    payeeMatches,
    matching,
    updateRows,
    markChecked,
    setMatching,
    loadLists,
    matchParsedRows,
    takeDedup,
    checkDuplicates,
    finishEdit,
    settleDuplicates,
  };
}

export type ImportRows = ReturnType<typeof useImportRows>;
