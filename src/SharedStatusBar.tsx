/**
 * Status bar for an open shared book: label, Save to share, and state banners.
 * Polls the backend status every 15 s. All backend calls go through the
 * `shared-book.ts` wrappers.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, CircleDot, CloudOff, Lock, TriangleAlert } from "lucide-react";
import { Button, InlineAlert } from "./components";
import {
  saveSharedBook,
  sharedBookStatus,
  statusLabel,
  type SharedBookStatus,
} from "./shared-book";

const STATE_ICONS: Record<NonNullable<SharedBookStatus["state"]>, ReactNode> = {
  saved: <Check size={14} />,
  unsaved: <CircleDot size={14} />,
  read_only: <Lock size={14} />,
  lock_lost: <Lock size={14} />,
  conflict: <TriangleAlert size={14} />,
  share_unreachable: <CloudOff size={14} />,
};

export const STATUS_POLL_MS = 15_000;

export type SharedStatusBarProps = {
  initialStatus: SharedBookStatus;
  /** Called whenever a new polled or saved status is stored. */
  onStatusChange?: (status: SharedBookStatus) => void;
};

export function SharedStatusBar({ initialStatus, onStatusChange }: SharedStatusBarProps) {
  const [status, setStatus] = useState<SharedBookStatus>(initialStatus);
  const [now, setNow] = useState(() => Date.now());
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), STATUS_POLL_MS);
    return () => clearInterval(tick);
  }, []);

  const onStatusChangeRef = useRef(onStatusChange);
  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  });

  useEffect(() => {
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
  }, []);

  async function handleSave() {
    setSaving(true);
    setSaveError(null);
    try {
      const next = await saveSharedBook();
      setStatus(next);
      onStatusChange?.(next);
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
        <span className="shared-status-state" role="status">
          <span className="shared-status-icon" aria-hidden="true">
            {status.state !== null && STATE_ICONS[status.state]}
          </span>
          <span className="shared-status-label">{statusLabel(status, now)}</span>
        </span>
        <Button size="sm" disabled={saving || locked} onClick={() => void handleSave()}>
          {saving ? "Saving…" : "Save to share"}
        </Button>
      </div>
      {status.state === "read_only" && (
        <InlineAlert tone="warning" className="shared-banner">
          {status.readOnlyReason
            ? `Read-only: ${status.readOnlyReason}. Changes can't be saved.`
            : "Read-only. Changes can't be saved."}
        </InlineAlert>
      )}
      {status.state === "lock_lost" && (
        <InlineAlert tone="warning" className="shared-banner">
          Another computer took over the shared book. This window is now read-only.
          {status.conflictCopyPath !== null &&
            ` Your unsaved changes were kept in ${status.conflictCopyPath}`}
        </InlineAlert>
      )}
      {status.conflictCopyReason === "shared_replaced" && status.conflictCopyPath !== null && (
        <InlineAlert tone="info" className="shared-banner">
          The shared book was replaced outside fin-app. This computer&apos;s last saved copy was
          kept in {status.conflictCopyPath}.
        </InlineAlert>
      )}
      {status.state === "conflict" && (
        <InlineAlert tone="warning" className="shared-banner">
          The shared book changed on another computer; your changes were not saved. Restart fin-app
          to choose which version to keep.
        </InlineAlert>
      )}
      {status.state === "share_unreachable" && (
        <InlineAlert tone="warning" className="shared-banner">
          The shared folder can&apos;t be reached. Changes are kept on this computer and saved when
          it is back.
        </InlineAlert>
      )}
      {status.lastError !== null && <p className="muted shared-last-error">{status.lastError}</p>}
      {saveError !== null && <InlineAlert tone="error">{saveError}</InlineAlert>}
    </div>
  );
}
