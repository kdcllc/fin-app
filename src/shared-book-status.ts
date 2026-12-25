/**
 * State for an open shared book: the polled status and the Save to share action, shared by the
 * sidebar status panel and the top-of-page alerts (`SharedStatusBar.tsx`). Polls the backend
 * every 15 s through the `shared-book.ts` wrappers.
 */
import { useEffect, useRef, useState } from "react";
import { saveSharedBook, sharedBookStatus, type SharedBookStatus } from "./shared-book";

export const STATUS_POLL_MS = 15_000;

export interface SharedStatusController {
  status: SharedBookStatus;
  now: number;
  saving: boolean;
  saveError: string | null;
  locked: boolean;
  save: () => Promise<void>;
}

/**
 * Owns the shared-book status for an open shared book. Pass `null` when the open book is not
 * shared: the hook then returns `null` and does not poll. A new `initialStatus` object (a
 * reopened book) replaces the stored status.
 */
export function useSharedBookStatus(
  initialStatus: SharedBookStatus | null,
  onStatusChange?: (status: SharedBookStatus) => void,
): SharedStatusController | null {
  const [seed, setSeed] = useState(initialStatus);
  const [status, setStatus] = useState<SharedBookStatus | null>(initialStatus);
  const [now, setNow] = useState(() => Date.now());
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  if (seed !== initialStatus) {
    setSeed(initialStatus);
    setStatus(initialStatus);
    setSaveError(null);
  }
  const enabled = initialStatus !== null;

  const onStatusChangeRef = useRef(onStatusChange);
  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  });

  useEffect(() => {
    if (!enabled) return;
    const tick = setInterval(() => setNow(Date.now()), STATUS_POLL_MS);
    return () => clearInterval(tick);
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void sharedBookStatus()
        .then((next) => {
          if (cancelled) return;
          setStatus(next);
          onStatusChangeRef.current?.(next);
          setNow(Date.now());
        })
        .catch(() => {
          // A failed poll keeps the last known status.
        });
    }, STATUS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [enabled]);

  if (status === null) return null;

  async function save() {
    setSaving(true);
    setSaveError(null);
    try {
      const next = await saveSharedBook();
      setStatus(next);
      onStatusChangeRef.current?.(next);
      setNow(Date.now());
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    }
    setSaving(false);
  }

  return {
    status,
    now,
    saving,
    saveError,
    locked: status.state === "read_only" || status.state === "lock_lost",
    save,
  };
}

/** True when `SharedStatusAlerts` has something to show. */
export function hasSharedAlerts(shared: SharedStatusController): boolean {
  const { status, saveError } = shared;
  return (
    status.state === "read_only" ||
    status.state === "lock_lost" ||
    status.state === "conflict" ||
    status.state === "share_unreachable" ||
    (status.conflictCopyReason === "shared_replaced" && status.conflictCopyPath !== null) ||
    status.lastError !== null ||
    saveError !== null
  );
}
