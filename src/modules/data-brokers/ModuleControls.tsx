/** Settings: delete all Data brokers data. Install and Remove live on the Modules screen. */
import { useState } from "react";
import { Button, Card, Dialog, Field, InlineAlert, TextInput } from "../../components";
import type { Repositories } from "../../core";
import { backupNow } from "../../backup";
import { tavilyClearKey } from "../../data-brokers-ipc";
import { outlookDisconnect, outlookModuleKey, saveOutlookConnection } from "../../outlook";
import { loadSettings } from "../../settings";
import { errorText } from "./labels";

const MODULE_ID = "data-brokers";
const GOES = [
  "family members and their details",
  "letters and their history",
  "replies",
  "sightings and searches",
  "this module's Outlook sign-in",
  "the Tavily key",
];

export function ModuleControls({
  repos,
  onModuleChanged,
}: {
  repos: Repositories;
  onModuleChanged?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");

  function close() {
    setConfirming(false);
    setTyped("");
  }

  async function deleteAll() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const app = await loadSettings();
      await backupNow(app.backups.retention);
      const conn = await repos.privacyOutlook.get();
      await repos.privacyData.deleteAll();
      const failed: string[] = [];
      try {
        if (conn !== null) await outlookDisconnect(conn.connection_id);
        if (app.bookPath)
          await saveOutlookConnection(outlookModuleKey(app.bookPath, MODULE_ID), null);
      } catch {
        failed.push("the Outlook sign-in");
      }
      try {
        await tavilyClearKey();
      } catch {
        failed.push("the Tavily key");
      }
      close();
      setNotice(
        failed.length === 0
          ? "All Data brokers data was deleted. A backup was made first."
          : `Data was deleted, but ${failed.join(" and ")} could not be removed. Remove it by hand.`,
      );
      onModuleChanged?.();
    } catch (e) {
      setError(`Nothing was deleted if this failed before the delete step. ${errorText(e)}`);
      close();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Delete data">
      <div className="settings-stack">
        <p>
          To hide the Privacy pages without deleting anything, remove the module under Settings,
          Modules.
        </p>
        <div className="settings-actions">
          <Button variant="danger" disabled={busy} onClick={() => setConfirming(true)}>
            Delete all Data brokers data…
          </Button>
        </div>
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
        {notice !== null && <InlineAlert tone="success">{notice}</InlineAlert>}
      </div>
      <Dialog
        open={confirming}
        title="Delete all Data brokers data"
        onClose={close}
        footer={
          <>
            <Button onClick={close} disabled={busy}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={busy || typed !== "DELETE"}
              onClick={() => void deleteAll()}
            >
              Delete everything
            </Button>
          </>
        }
      >
        <p>A backup of the book is made first. This permanently deletes:</p>
        <ul>
          {GOES.map((g) => (
            <li key={g}>{g}</li>
          ))}
        </ul>
        <Field label="Type DELETE to confirm">
          <TextInput value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
        </Field>
      </Dialog>
    </Card>
  );
}
