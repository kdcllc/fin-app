import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildPayload,
  planPush,
  pushFromDefault,
  recordPushResult,
  sha256Hex,
  type PushCandidate,
  type PushPayload,
  type PushRefusal,
  type PushResult,
  type Repositories,
} from "../../core";
import { gnucashReadBook } from "../../gnucash-book";
import { gnucashPushTransactions } from "../../gnucash-push";
import { toUiErrorMessage } from "./model";

const LOCKED_MESSAGE = "GnuCash has the book open. Close it and try again.";
const SIDECAR_MESSAGE =
  "GnuCash may not have closed the book cleanly; open and close it in GnuCash, then try again.";
/** The writer's leftover-sidecar message (`gnucash_writer.rs`) always contains this phrase. */
const SIDECAR_PHRASE = /open and close it in GnuCash/i;
const BACKUP_AT = /the backup is at (.+)$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

async function hashOf(bookPath: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(bookPath));
}

/** Plain words for a refusal; `locked` keeps its fixed text unless GnuCash left a sidecar. */
export function refusalMessage(refusal: PushRefusal): string {
  switch (refusal.code) {
    case "locked":
      return SIDECAR_PHRASE.test(refusal.message) ? SIDECAR_MESSAGE : LOCKED_MESSAGE;
    case "unknown_schema":
      return `This GnuCash book version is not supported: ${refusal.message}`;
    case "not_sqlite":
      return "The linked book is not a SQLite book. Save the book as SQLite in GnuCash to push from fin-app.";
    case "invalid_payload":
      return `The transactions could not be written: ${refusal.message}`;
    case "backup_failed":
      return `fin-app could not back up the book, so nothing was written: ${refusal.message}`;
    case "changed_during_push":
      return "The book changed while pushing; nothing was replaced.";
    case "verify_failed":
      return refusal.message;
    default:
      return `The push failed: ${refusal.message}`;
  }
}

function isRefusal(error: unknown): error is PushRefusal {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code: unknown }).code === "string" &&
    "message" in error
  );
}

/** Ready rows start ticked; possible duplicates, changed and skipped rows start unticked. */
export function defaultTicks(candidates: PushCandidate[]): Set<number> {
  return new Set(candidates.filter((c) => c.status === "ready").map((c) => c.transactionId));
}

/** Only ready rows and possible duplicates can be ticked. */
export function isTickable(candidate: PushCandidate): boolean {
  return candidate.status === "ready" || candidate.status === "possible_duplicate";
}

export interface PushOutcome {
  result: PushResult;
}

export interface UsePushArgs {
  repos: Repositories;
  bookPath: string | null;
  /** Re-reads the linked book's probe state after a push. */
  onPushed: () => Promise<void> | void;
}

/** Push-tab state: the from date, the checked candidates, ticks, and the push flow. */
export function usePush({ repos, bookPath, onPushed }: UsePushArgs) {
  const [pushFrom, setPushFromState] = useState<string>("");
  const [candidates, setCandidates] = useState<PushCandidate[] | null>(null);
  const [ticked, setTicked] = useState<Set<number>>(() => new Set());
  const [checking, setChecking] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [backupNote, setBackupNote] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<PushOutcome | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  /** True after a date change dropped the list; the next complete date checks again. */
  const staleRef = useRef(false);

  // The default is the day after the newest transaction pushed to the linked book.
  useEffect(() => {
    let cancelled = false;
    if (bookPath === null) return undefined;
    void hashOf(bookPath)
      .then((hash) => pushFromDefault(repos, hash))
      .then((date) => {
        if (!cancelled) setPushFromState(date);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(toUiErrorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos, bookPath]);

  const runCheck = useCallback(
    async (from: string) => {
      if (bookPath === null || from === "") return;
      staleRef.current = false;
      setChecking(true);
      setError(null);
      setBackupNote(null);
      setOutcome(null);
      try {
        const book = await gnucashReadBook(bookPath);
        const next = await planPush(repos, book, {
          pushFrom: from,
          bookPathHash: await hashOf(bookPath),
        });
        setCandidates(next);
        setTicked(defaultTicks(next));
      } catch (e) {
        setError(toUiErrorMessage(e));
      } finally {
        setChecking(false);
      }
    },
    [bookPath, repos],
  );

  const check = useCallback(() => runCheck(pushFrom), [runCheck, pushFrom]);

  /** Moving the date drops the old list; a complete date re-checks so the list matches it. */
  const setPushFrom = useCallback(
    (date: string) => {
      setPushFromState(date);
      if (candidates !== null) {
        staleRef.current = true;
        setCandidates(null);
        setTicked(new Set());
      }
      if (staleRef.current && ISO_DATE.test(date)) void runCheck(date);
    },
    [candidates, runCheck],
  );

  const toggle = useCallback((id: number, on: boolean) => {
    setTicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const counts = useMemo(() => {
    const list = candidates ?? [];
    return {
      total: list.length,
      ready: list.filter((c) => c.status === "ready").length,
      duplicates: list.filter((c) => c.status === "possible_duplicate").length,
      changed: list.filter((c) => c.status === "changed_since_push").length,
      skipped: list.filter((c) => c.status === "skipped").length,
    };
  }, [candidates]);

  const pushDisabledReason =
    counts.total === 0
      ? "There is nothing to push from this date."
      : ticked.size === 0
        ? "Tick at least one transaction to push."
        : "";

  const push = useCallback(async () => {
    setConfirmOpen(false);
    if (bookPath === null || ticked.size === 0) return;
    setPushing(true);
    setError(null);
    setBackupNote(null);
    let payload: PushPayload | null = null;
    let written: PushResult | null = null;
    let recorded = false;
    try {
      const book = await gnucashReadBook(bookPath);
      const bookHash = await hashOf(bookPath);
      payload = await buildPayload(repos, book, [...ticked], bookHash);
      const result = await gnucashPushTransactions(bookPath, payload);
      written = result;
      await recordPushResult(repos, result, payload, bookHash);
      recorded = true;
      setOutcome({ result });
      setCandidates(null);
      setTicked(new Set());
      await onPushed();
    } catch (e) {
      if (recorded && written !== null) {
        // Recorded fine; only refreshing the book's status failed. The result card stays.
        setError(
          `The push was recorded, but fin-app could not refresh the book's status (${toUiErrorMessage(e)}). Run Check again.`,
        );
      } else if (written !== null) {
        // The book was already updated: never allow a second push without a new Check.
        setCandidates(null);
        setTicked(new Set());
        setBackupNote(written.backupPath);
        setError(
          `The book was updated, but fin-app could not finish recording it (${toUiErrorMessage(e)}). The backup is at ${written.backupPath}. Run Check before pushing again.`,
        );
      } else if (isRefusal(e)) {
        setError(refusalMessage(e));
        if (e.code === "verify_failed" && payload !== null && (e.written ?? []).length > 0) {
          // The book was replaced: record what was written so it is never offered again.
          const backupPath = BACKUP_AT.exec(e.message)?.[1] ?? "unknown";
          setBackupNote(backupPath);
          try {
            await recordPushResult(
              repos,
              { backupPath, written: e.written ?? [], verified: false },
              payload,
              await hashOf(bookPath),
            );
          } catch (recordError) {
            setError(`${refusalMessage(e)} (${toUiErrorMessage(recordError)})`);
          }
          setCandidates(null);
          setTicked(new Set());
        }
      } else {
        setError(toUiErrorMessage(e));
      }
    } finally {
      setPushing(false);
    }
  }, [bookPath, onPushed, repos, ticked]);

  return {
    pushFrom,
    setPushFrom,
    candidates,
    ticked,
    toggle,
    counts,
    checking,
    pushing,
    error,
    backupNote,
    outcome,
    confirmOpen,
    setConfirmOpen,
    pushDisabledReason,
    check,
    push,
  };
}

export type PushState = ReturnType<typeof usePush>;
