/**
 * Shared-book status: one hook that owns the polled status and the Save to share action, and
 * two views of it. `SharedStatusPanel` is the compact label + Save to share block at the foot
 * of the sidebar; `SharedStatusAlerts` holds the state banners (read-only, lock lost,
 * conflict, share unreachable, save errors) that stay at the top of the main column, because
 * they block saving and must not be missed. `SharedStatusBar` composes both for callers that
 * want them together. Polls the backend status every 15 s. All backend calls go through the
 * `shared-book.ts` wrappers (see `shared-book-status.ts`).
 */
import type { ReactNode } from "react";
import { Check, CircleDot, CloudOff, Lock, TriangleAlert } from "lucide-react";
import { Button, InlineAlert } from "./components";
import { statusLabel, type SharedBookStatus } from "./shared-book";
import { useSharedBookStatus, type SharedStatusController } from "./shared-book-status";

const STATE_ICONS: Record<NonNullable<SharedBookStatus["state"]>, ReactNode> = {
  saved: <Check size={14} />,
  unsaved: <CircleDot size={14} />,
  read_only: <Lock size={14} />,
  lock_lost: <Lock size={14} />,
  conflict: <TriangleAlert size={14} />,
  share_unreachable: <CloudOff size={14} />,
};

export interface SharedStatusPanelProps {
  shared: SharedStatusController;
  /** Collapsed sidebar: icon-only Save button whose name and tooltip carry the status. */
  collapsed?: boolean;
}

/** Compact status label and Save to share button for the sidebar foot. */
export function SharedStatusPanel({ shared, collapsed = false }: SharedStatusPanelProps) {
  const { status, now, saving, locked } = shared;
  const label = statusLabel(status, now);
  const icon = status.state !== null ? STATE_ICONS[status.state] : null;
  const buttonText = saving ? "Saving…" : "Save to share";
  if (collapsed) {
    return (
      <div className="shared-status-panel" data-collapsed="">
        <span className="ui-visually-hidden" role="status">
          {label}
        </span>
        <button
          type="button"
          className="nav-item shared-status-panel__icon-button"
          aria-label={buttonText}
          title={`${label} — ${buttonText}`}
          disabled={saving || locked}
          onClick={() => void shared.save()}
        >
          <span className="shared-status-icon" aria-hidden="true">
            {icon}
          </span>
        </button>
      </div>
    );
  }
  return (
    <div className="shared-status-panel">
      <span className="shared-status-state" role="status">
        <span className="shared-status-icon" aria-hidden="true">
          {icon}
        </span>
        <span className="shared-status-label">{label}</span>
      </span>
      <Button size="sm" disabled={saving || locked} onClick={() => void shared.save()}>
        {buttonText}
      </Button>
    </div>
  );
}

/** State banners for the shared book; renders nothing when there is nothing to report. */
export function SharedStatusAlerts({ shared }: { shared: SharedStatusController }) {
  const { status, saveError } = shared;
  return (
    <>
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
    </>
  );
}

export type SharedStatusBarProps = {
  initialStatus: SharedBookStatus;
  /** Called whenever a new polled or saved status is stored. */
  onStatusChange?: (status: SharedBookStatus) => void;
};

/** Panel and alerts together, in one block. */
export function SharedStatusBar({ initialStatus, onStatusChange }: SharedStatusBarProps) {
  const shared = useSharedBookStatus(initialStatus, onStatusChange);
  if (shared === null) return null;
  return (
    <div className="shared-status-bar">
      <SharedStatusPanel shared={shared} />
      <SharedStatusAlerts shared={shared} />
    </div>
  );
}
