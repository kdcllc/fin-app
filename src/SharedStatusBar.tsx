/**
 * Status bar for an open shared book: label, Save to share, and state banners.
 * Polls the backend status every 15 s. All backend calls go through the
 * `shared-book.ts` wrappers.
 */
import { useEffect, useState } from "react";
import {
  saveSharedBook,
  sharedBookStatus,
  statusLabel,
  type SharedBookStatus,
} from "./shared-book";

export const STATUS_POLL_MS = 15_000;

export type SharedStatusBarProps = {
  initialStatus: SharedBookStatus;
};

export function SharedStatusBar({ initialStatus }: SharedStatusBarProps) {
  const [status, setStatus] = useState<SharedBookStatus>(initialStatus);
  const [now, setNow] = useState(() => Date.now());
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), STATUS_POLL_MS);
    return () => clearInterval(tick);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const timer = setInterval(() => {
      void sharedBookStatus()
        .then((next) => {
          if (cancelled) return;
          setStatus(next);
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
  }, []);

  async function handleSave() {
    setSaving(true);
    setSaveError(null);
    try {
      const next = await saveSharedBook();
      setStatus(next);
      setNow(Date.now());
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    }
    setSaving(false);
  }

  const locked = status.state === "read_only" || status.state === "lock_lost";

  return (
    <div className="shared-status-bar">
      <div className="shared-status-row">
        <span className="shared-status-label">{statusLabel(status, now)}</span>
        <button type="button" disabled={saving || locked} onClick={() => void handleSave()}>
          Save to share
        </button>
      </div>
      {status.state === "read_only" && (
        <p className="shared-banner" role="status">
          {status.readOnlyReason
            ? `Read-only: ${status.readOnlyReason}. Changes can't be saved.`
            : "Read-only. Changes can't be saved."}
        </p>
      )}
      {status.state === "lock_lost" && (
        <p className="shared-banner" role="status">
          Another computer took over the shared book. This window is now read-only.
          {status.conflictCopyPath !== null &&
            ` Your unsaved changes were kept in ${status.conflictCopyPath}`}
        </p>
      )}
      {status.state === "conflict" && (
        <p className="shared-banner" role="status">
          The shared book changed on another computer; your changes were not saved. Restart fin-app
          to choose which version to keep.
        </p>
      )}
      {status.state === "share_unreachable" && (
        <p className="shared-banner" role="status">
          The shared folder can&apos;t be reached. Changes are kept on this computer and saved when
          it is back.
        </p>
      )}
      {status.lastError !== null && <p className="muted shared-last-error">{status.lastError}</p>}
      {saveError !== null && <p className="error">{saveError}</p>}
    </div>
  );
}
