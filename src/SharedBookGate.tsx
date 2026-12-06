/**
 * Gate shown while opening a shared book: probes the share and shows the
 * right screen (unreachable, missing, recovery, lock held) or opens directly.
 * All backend calls go through the `shared-book.ts` wrappers.
 */
import { useEffect, useRef, useState } from "react";
import {
  describeLockHolder,
  openSharedBook,
  probeSharedBook,
  type LockInfo,
  type OpenIntent,
  type RecoveryChoice,
  type SharedOpenResult,
  type SharedProbe,
} from "./shared-book";

export type SharedBookGateProps = {
  sharedPath: string;
  onOpened: (result: SharedOpenResult) => Promise<void>;
  onChooseAnotherBook: () => void;
};

type Screen =
  | { kind: "checking" }
  | { kind: "unreachable"; probe: SharedProbe }
  | { kind: "missing"; probe: SharedProbe }
  | { kind: "recovery"; probe: SharedProbe }
  | { kind: "lock"; probe: SharedProbe };

type Confirm =
  { kind: "discard" } | { kind: "create" } | { kind: "take_over"; recovery?: RecoveryChoice };

const LOCK_HELD_PREFIX = "the shared book is in use on";
const RECOVERY_NOTE =
  "The other version is kept as a copy in the conflicts folder next to the shared book.";

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function SharedBookGate({ sharedPath, onOpened, onChooseAnotherBook }: SharedBookGateProps) {
  const [screen, setScreen] = useState<Screen>({ kind: "checking" });
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const startedFor = useRef<string | null>(null);

  async function open(
    intent: OpenIntent,
    recovery?: RecoveryChoice,
    chained = false,
  ): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const result = await openSharedBook(sharedPath, intent, recovery);
      await onOpened(result);
      return;
    } catch (e) {
      const message = errorMessage(e);
      // A lock-held failure re-probes at most once per user action or mount, so a
      // probe/open disagreement can never loop on its own.
      if (
        (intent === "write" || intent === "take_over") &&
        message.startsWith(LOCK_HELD_PREFIX) &&
        !chained
      ) {
        await probe(true, true);
      }
      setError(message);
    }
    setBusy(false);
  }

  async function probe(keepError = false, chained = false): Promise<void> {
    setBusy(true);
    if (!keepError) setError(null);
    setConfirm(null);
    try {
      const p = await probeSharedBook(sharedPath);
      setNow(Date.now());
      if (p.openHere) {
        setScreen({ kind: "checking" });
        await open("write", undefined, chained);
        return;
      }
      if (!p.reachable) {
        setScreen({ kind: "unreachable", probe: p });
      } else if (!p.exists) {
        setScreen({ kind: "missing", probe: p });
      } else if (p.lock !== null && !p.lockStale && !p.lockIsOwnComputer) {
        setScreen({ kind: "lock", probe: p });
      } else if (p.local.kind === "unsaved") {
        setScreen({ kind: "recovery", probe: p });
      } else if (p.lock !== null) {
        setScreen({ kind: "lock", probe: p });
      } else {
        setScreen({ kind: "checking" });
        await open("write", undefined, chained);
        return;
      }
    } catch (e) {
      setError(errorMessage(e));
    }
    setBusy(false);
  }

  useEffect(() => {
    if (startedFor.current === sharedPath) return;
    startedFor.current = sharedPath;
    void probe();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sharedPath]);

  const errorBlock =
    error !== null ? (
      <p className="error" role="alert">
        {error}
      </p>
    ) : null;

  const wrap = (children: React.ReactNode) => (
    <div className="first-run">
      <div className="first-run-card">
        {children}
        {errorBlock}
      </div>
    </div>
  );

  if (screen.kind === "checking") {
    return (
      <div className="first-run">
        <div className="first-run-card">
          {error === null ? (
            <p className="muted">Checking the shared folder…</p>
          ) : (
            <>
              <p className="muted">Checking the shared folder…</p>
              {errorBlock}
              <div className="first-run-actions">
                <button type="button" disabled={busy} onClick={() => void probe()}>
                  Retry
                </button>
                <button type="button" disabled={busy} onClick={onChooseAnotherBook}>
                  Choose another book
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  const p = screen.probe;
  const chooseRecovery = (recovery: RecoveryChoice) => {
    if (p.lock !== null) {
      setConfirm({ kind: "take_over", recovery });
      return;
    }
    void open("write", recovery);
  };
  const lock: LockInfo | null = p.lock;

  const localCopyButton = p.hasLocalCopy ? (
    <button type="button" disabled={busy} onClick={() => void open("local_copy_read_only")}>
      Open the last local copy (read-only)
    </button>
  ) : null;
  const retryButton = (
    <button type="button" disabled={busy} onClick={() => void probe()}>
      Retry
    </button>
  );
  const anotherButton = (
    <button type="button" disabled={busy} onClick={onChooseAnotherBook}>
      Choose another book
    </button>
  );

  if (screen.kind === "unreachable") {
    return wrap(
      <>
        <h1>The shared folder can&apos;t be reached</h1>
        <p>
          <code>{sharedPath}</code>
        </p>
        <div className="first-run-actions">
          {retryButton}
          {localCopyButton}
          {anotherButton}
        </div>
      </>,
    );
  }

  if (screen.kind === "missing") {
    if (confirm?.kind === "create") {
      return wrap(
        <>
          <p>Create a new, empty shared book in this folder?</p>
          <div className="first-run-actions">
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => void open("write")}
            >
              Create
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirm(null)}>
              Cancel
            </button>
          </div>
        </>,
      );
    }
    return wrap(
      p.hasLocalCopy ? (
        <>
          <p>
            The shared book is missing from <code>{sharedPath}</code>, but this computer has a copy
            of it. Check that the shared folder is connected.
          </p>
          <div className="first-run-actions">
            {retryButton}
            {localCopyButton}
            {anotherButton}
          </div>
        </>
      ) : (
        <>
          <p>
            No book was found at <code>{sharedPath}</code>.
          </p>
          <div className="first-run-actions">
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => setConfirm({ kind: "create" })}
            >
              Create a new shared book here
            </button>
            {retryButton}
            {anotherButton}
          </div>
        </>
      ),
    );
  }

  const takeOverWarning = (recovery?: RecoveryChoice) => (
    <>
      <p>
        Taking over can lose unsaved work on{" "}
        <strong>{lock?.computer ?? "the other computer"}</strong>. Continue?
      </p>
      <div className="first-run-actions">
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() => void open("take_over", recovery)}
        >
          Take over
        </button>
        <button type="button" disabled={busy} onClick={() => setConfirm(null)}>
          Cancel
        </button>
      </div>
    </>
  );

  if (screen.kind === "recovery") {
    if (confirm?.kind === "take_over") {
      return wrap(takeOverWarning(confirm.recovery));
    }
    if (confirm?.kind === "discard") {
      return wrap(
        <>
          <p>Discard the unsaved changes on this computer? This can&apos;t be undone.</p>
          <div className="first-run-actions">
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => chooseRecovery("discard_local")}
            >
              Discard
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirm(null)}>
              Cancel
            </button>
          </div>
        </>,
      );
    }
    const local = p.local.kind === "unsaved" ? p.local : null;
    return wrap(
      <>
        <h1>Unsaved changes</h1>
        {lock !== null && <p>The shared book is locked by {describeLockHolder(lock, now)}.</p>}
        {local?.sharedUnchanged === true ? (
          <>
            <p>
              This computer has changes that were not saved to the share (last changed{" "}
              {new Date(local.localModifiedUnix * 1000).toLocaleString()}).
            </p>
            <div className="first-run-actions">
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => chooseRecovery("write_back_local")}
              >
                Save my changes to the share
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setConfirm({ kind: "discard" });
                }}
              >
                Discard my changes
              </button>
            </div>
          </>
        ) : (
          <>
            <p>
              The shared book was changed on another computer after this computer&apos;s last save.
            </p>
            <div className="first-run-actions">
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => chooseRecovery("keep_local")}
              >
                Keep my version
              </button>
              <button type="button" disabled={busy} onClick={() => chooseRecovery("keep_shared")}>
                Keep the shared version
              </button>
            </div>
            <p className="muted">{RECOVERY_NOTE}</p>
          </>
        )}
        {anotherButton}
      </>,
    );
  }

  // lock screen
  if (confirm?.kind === "take_over") {
    return wrap(takeOverWarning(confirm.recovery));
  }
  const canTakeOver = p.lockStale || p.lockIsOwnComputer;
  return wrap(
    <>
      <h1>The shared book is in use</h1>
      {lock !== null && <p>The shared book is open on {describeLockHolder(lock, now)}.</p>}
      <div className="first-run-actions">
        <button type="button" disabled={busy} onClick={() => void open("read_only")}>
          Open read-only
        </button>
        <button
          type="button"
          disabled={busy || !canTakeOver}
          onClick={() => setConfirm({ kind: "take_over" })}
        >
          Take over
        </button>
        {retryButton}
        {anotherButton}
      </div>
      {!canTakeOver && (
        <p className="muted">Available when the other computer has been inactive for 10 minutes</p>
      )}
    </>,
  );
}
