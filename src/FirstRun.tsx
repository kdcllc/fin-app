/**
 * First-run screen: pick where the book (SQLite file) lives. Offers a
 * directory picker for a user-visible, easy-to-back-up folder, with the app
 * config dir as the default fallback. If a book file already exists in the
 * chosen folder it is opened as-is (no copy/move).
 */
import { useEffect, useState } from "react";
import { appConfigDir, join } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import { BOOK_FILE_NAME } from "./book";
import { Button, Card, InlineAlert } from "./components";

interface FirstRunProps {
  /** Called with the absolute book file path once the user has chosen. */
  onChoose: (bookPath: string) => Promise<void>;
  /** Called with the shared book file path; the shared button shows only when given. */
  onChooseShared?: (sharedBookPath: string) => Promise<void>;
  /** The shared book this computer last used; offered for reopening when set. */
  lastSharedPath?: string | null;
}

export function FirstRun({ onChoose, onChooseShared, lastSharedPath = null }: FirstRunProps) {
  const [defaultDir, setDefaultDir] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    appConfigDir()
      .then(setDefaultDir)
      .catch(() => setDefaultDir(null));
  }, []);

  async function choose(dir: string) {
    setBusy(true);
    setError(null);
    try {
      await onChoose(await join(dir, BOOK_FILE_NAME));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  async function pickSharedFolder() {
    if (onChooseShared === undefined) return;
    setError(null);
    const dir = await open({
      directory: true,
      title: "Choose the shared folder",
    });
    if (typeof dir !== "string") return;
    setBusy(true);
    try {
      await onChooseShared(await join(dir, BOOK_FILE_NAME));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  async function reopenShared() {
    if (onChooseShared === undefined || lastSharedPath === null) return;
    setError(null);
    setBusy(true);
    try {
      await onChooseShared(lastSharedPath);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  async function pickFolder() {
    setError(null);
    const dir = await open({
      directory: true,
      title: "Choose a folder for your book",
    });
    if (typeof dir === "string") {
      await choose(dir);
    }
  }

  return (
    <main className="first-run">
      <Card className="first-run-card">
        <h1>Welcome to fin-app</h1>
        <p>
          Your book is a single SQLite file (<code>{BOOK_FILE_NAME}</code>) that holds all your
          data. Pick a folder that is easy to find and back up — for example Documents. To use one
          book from several computers, choose Open a shared book.
        </p>
        <p className="muted">
          If a book file already exists in the folder you pick, it is opened as-is.
        </p>
        <p className="muted">
          Next, add your accounts and import your data. The Help page in the sidebar explains each
          step.
        </p>
        <div className="first-run-actions">
          <Button variant="primary" onClick={pickFolder} disabled={busy}>
            Choose a folder…
          </Button>
          <Button
            onClick={() => defaultDir && choose(defaultDir)}
            disabled={busy || defaultDir === null}
          >
            Keep the current location
          </Button>
          {onChooseShared !== undefined && (
            <Button onClick={pickSharedFolder} disabled={busy}>
              Open a shared book…
            </Button>
          )}
          {onChooseShared !== undefined && lastSharedPath !== null && (
            <Button onClick={reopenShared} disabled={busy}>
              Reopen shared book
            </Button>
          )}
        </div>
        {onChooseShared !== undefined && lastSharedPath !== null && (
          <p className="muted">
            Last shared book: <code>{lastSharedPath}</code>
          </p>
        )}
        {onChooseShared !== undefined && (
          <p className="muted">
            Use a network folder to share one book between computers. Only one computer can make
            changes at a time.
          </p>
        )}
        {defaultDir !== null && (
          <p className="muted">
            Current location: <code>{defaultDir}</code>
          </p>
        )}
        {busy && error === null && (
          <p className="first-run-status" role="status">
            Opening your book…
          </p>
        )}
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      </Card>
    </main>
  );
}
