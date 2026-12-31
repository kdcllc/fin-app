/**
 * State of one account's statement library panel: the stored files and the actions on them.
 * Data goes through `repos.statementLibrary` and `src/statement-library.ts` only (no SQL).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  StatementLibraryError,
  buildMonthGrid,
  statementYearRange,
  type Repositories,
  type StatementFile,
  type StatementYearRow,
} from "../../core";
import { GENERIC_ERROR_TEXT, validationMessage } from "../../components/error-text";

/** The text shown for a failure: library and validation messages are written for the user. */
export function libraryErrorText(e: unknown): string {
  if (e instanceof StatementLibraryError) return e.message;
  return validationMessage(e) ?? GENERIC_ERROR_TEXT;
}

export const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** `YYYY-MM` of today. */
export function currentMonth(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

export interface StatementLibraryState {
  files: StatementFile[];
  /** One row per year, newest first. */
  grid: StatementYearRow[];
  undated: StatementFile[];
  loading: boolean;
  error: string | null;
  setError: (message: string | null) => void;
  reload: () => Promise<void>;
}

export function useStatementLibrary(repos: Repositories, accountId: number): StatementLibraryState {
  const [files, setFiles] = useState<StatementFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const reload = useCallback(async () => {
    seq.current += 1;
    const mine = seq.current;
    try {
      const list = await repos.statementLibrary.listByAccount(accountId);
      if (mine !== seq.current) return;
      setFiles(list);
      setError(null);
    } catch (e) {
      if (mine === seq.current) setError(libraryErrorText(e));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [repos, accountId]);

  useEffect(() => {
    // Initial load of the account's files.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload();
    return () => {
      seq.current += 1;
    };
  }, [reload]);

  const years = statementYearRange(files, new Date().getFullYear());
  const grid = buildMonthGrid(files, years).reverse();
  const undated = files.filter((f) => f.periodMonth === null);
  return { files, grid, undated, loading, error, setError, reload };
}
