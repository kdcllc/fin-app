/**
 * Outlook connection of one business (Email tab). The application (client) ID is shared by all
 * businesses; each business keeps its own signed-in account. Both, and the sign-in itself, are
 * kept in the book (see `src/outlook.ts`), so every computer that opens the book can send. The
 * connection is saved at once, not with the form's Save button.
 */
import { useEffect, useRef, useState } from "react";
import {
  Button,
  Dialog,
  Field,
  InlineAlert,
  TextInput,
  outlookErrorText,
} from "../../../components";
import {
  DEFAULT_OUTLOOK,
  loadOutlookSettings,
  outlookCancelConnect,
  outlookDisconnect,
  outlookHasSignIn,
  outlookSend,
  outlookKey,
  saveOutlookConnection,
  setOutlookClientId,
  toOutlookError,
  type OutlookError,
} from "../../../outlook";
import type { OutlookConnection as StoredConnection, OutlookSettings } from "../../../settings";
import { loadSettings } from "../../../settings";
import { connectOutlookAccount } from "../use-email-review";

const CLIENT_ID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

type Wait = "idle" | "connecting";

function connectError(e: OutlookError): string | null {
  if (e.code === "cancelled") return null;
  return outlookErrorText(e);
}

export function OutlookConnection({ businessId }: { businessId: number | null }) {
  const [loaded, setLoaded] = useState(false);
  const [bookPath, setBookPath] = useState<string | null>(null);
  const [settings, setSettings] = useState<OutlookSettings>({ clientId: null, connections: {} });
  const [idText, setIdText] = useState("");
  const [idError, setIdError] = useState<string | null>(null);
  const [wait, setWait] = useState<Wait>("idle");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [signIn, setSignIn] = useState<{ id: string; ok: boolean } | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const goneRef = useRef(false);
  const waitRef = useRef<Wait>("idle");

  const key = bookPath !== null && businessId !== null ? outlookKey(bookPath, businessId) : null;
  const connection: StoredConnection | null =
    key !== null ? (settings.connections[key] ?? null) : null;
  const clientId = settings.clientId;
  const idValid = clientId !== null && CLIENT_ID_RE.test(clientId);

  useEffect(() => {
    goneRef.current = false;
    let cancelled = false;
    void (async () => {
      // Any failure to read means "not connected", never an unhandled rejection.
      const path = await Promise.resolve()
        .then(() => loadSettings())
        .then(
          (loaded) => loaded.bookPath ?? null,
          () => null,
        );
      const stored = await Promise.resolve()
        .then(() => loadOutlookSettings())
        .catch(() => DEFAULT_OUTLOOK);
      if (cancelled) return;
      setBookPath(path);
      setSettings(stored);
      setIdText(stored.clientId ?? "");
      setLoaded(true);
    })();
    return () => {
      cancelled = true;
      goneRef.current = true;
      // Leaving the tab or page cancels a sign-in that is still waiting.
      if (waitRef.current === "connecting") void outlookCancelConnect().catch(() => undefined);
    };
  }, []);

  const connectionId = connection?.connectionId ?? null;
  const hasSignIn = signIn !== null && signIn.id === connectionId ? signIn.ok : null;
  useEffect(() => {
    if (connectionId === null) return;
    let cancelled = false;
    void outlookHasSignIn(connectionId)
      .then((ok) => {
        if (!cancelled) setSignIn({ id: connectionId, ok });
      })
      .catch(() => {
        if (!cancelled) setSignIn({ id: connectionId, ok: false });
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId]);

  function setWaiting(next: Wait) {
    waitRef.current = next;
    setWait(next);
  }

  async function saveClientId(removeOld: boolean) {
    const next = idText.trim();
    setPendingId(null);
    setError(null);
    try {
      if (removeOld) {
        for (const [k, c] of Object.entries(settings.connections)) {
          await outlookDisconnect(c.connectionId).catch(() => undefined);
          await saveOutlookConnection(k, null);
        }
      }
      const updated = await setOutlookClientId(next === "" ? null : next);
      setSettings(updated);
      setNotice(
        removeOld
          ? "Application ID saved. The old sign-ins were removed; connect each account again."
          : "Application ID saved.",
      );
    } catch (e) {
      setError(
        `The application ID could not be saved: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  function submitClientId() {
    setNotice(null);
    const next = idText.trim();
    if (next !== "" && !CLIENT_ID_RE.test(next)) {
      setIdError("An application (client) ID looks like 11111111-2222-3333-4444-555555555555.");
      return;
    }
    setIdError(null);
    if (next === (clientId ?? "")) return;
    if (clientId !== null && Object.keys(settings.connections).length > 0) {
      setPendingId(next);
      return;
    }
    void saveClientId(false);
  }

  const [testing, setTesting] = useState(false);

  /** A short email to the connected address, with no attachment: proves sign-in and sending. */
  async function sendTest() {
    if (connection === null || clientId === null || testing) return;
    setTesting(true);
    setError(null);
    setNotice(null);
    try {
      await outlookSend(clientId, connection.connectionId, {
        to: [connection.address],
        cc: [],
        subject: "fin-app test email",
        body: "This test email was sent by fin-app to check the Outlook connection. No action is needed.",
        attachments: [],
      });
      if (!goneRef.current) {
        setNotice(`Test email sent to ${connection.address}. Check that inbox.`);
      }
    } catch (e) {
      if (!goneRef.current) {
        const err = toOutlookError(e);
        setError(
          err.code === "send_unknown"
            ? `Test email: ${outlookErrorText(err)}`
            : `Test email not sent: ${outlookErrorText(err)}`,
        );
      }
    } finally {
      if (!goneRef.current) setTesting(false);
    }
  }

  async function connect() {
    if (key === null || !idValid || clientId === null || waitRef.current === "connecting") return;
    setError(null);
    setNotice(null);
    setWaiting("connecting");
    try {
      const account = await connectOutlookAccount({
        clientId,
        key,
        oldConnectionId: connection?.connectionId ?? null,
        isGone: () => goneRef.current,
      });
      if (account === null || goneRef.current) return;
      setSettings(await loadOutlookSettings());
      setNotice(`Connected ${account.address}.`);
    } catch (e) {
      if (goneRef.current) return;
      const text = connectError(toOutlookError(e));
      setError(
        e instanceof Error && !("code" in e)
          ? `The sign-in could not be saved: ${e.message}`
          : text,
      );
    } finally {
      if (!goneRef.current) setWaiting("idle");
    }
  }

  async function disconnect() {
    setConfirmDisconnect(false);
    if (key === null || connection === null) return;
    setError(null);
    try {
      await saveOutlookConnection(key, null);
      await outlookDisconnect(connection.connectionId).catch(() => undefined);
      setSettings(await loadOutlookSettings());
      setNotice("Disconnected.");
    } catch (e) {
      setError(`Could not disconnect: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const connecting = wait === "connecting";
  let reason: string | null = null;
  if (businessId === null) reason = "Save the business first, then connect Outlook.";
  else if (!idValid) reason = "Enter a valid application (client) ID above first.";
  else if (key === null) reason = "The open book could not be identified.";

  const idDirty = idText.trim() !== (clientId ?? "");

  return (
    <fieldset className="settings-radio-group outlook-connection">
      <legend>Send with Outlook</legend>
      <p className="ui-field__hint">
        Connect an Outlook account to send invoices, estimates, reminders and statements from
        fin-app. The sign-in is saved in the book, so every computer that opens this book can send
        without signing in again. Anyone who can open or copy the book file can send as this account
        until you disconnect it.
      </p>
      <Field
        label="Application (client) ID"
        error={idError ?? undefined}
        hint="Not a secret. It names the app registered in Microsoft Entra for fin-app, and is saved in the book and shared by all businesses."
      >
        <TextInput
          value={idText}
          onChange={(e) => setIdText(e.target.value)}
          placeholder="11111111-2222-3333-4444-555555555555"
          disabled={!loaded || connecting}
        />
      </Field>
      <div className="outlook-connection__row">
        <Button disabled={!loaded || connecting || !idDirty} onClick={submitClientId}>
          Save ID
        </Button>
      </div>

      {!loaded ? null : connection === null ? (
        <div className="outlook-connection__state">
          {connecting ? (
            <>
              <span role="status">Finish signing in in your browser</span>
              <Button onClick={() => void outlookCancelConnect().catch(() => undefined)}>
                Cancel
              </Button>
            </>
          ) : (
            <>
              <Button variant="primary" disabled={reason !== null} onClick={() => void connect()}>
                Connect Outlook…
              </Button>
              {reason !== null && <span className="outlook-connection__reason">{reason}</span>}
            </>
          )}
        </div>
      ) : (
        <div className="outlook-connection__state">
          <span>
            Connected as <strong>{connection.address}</strong>
          </span>
          {connecting ? (
            <>
              <span role="status">Finish signing in in your browser</span>
              <Button onClick={() => void outlookCancelConnect().catch(() => undefined)}>
                Cancel
              </Button>
            </>
          ) : (
            <>
              {hasSignIn === false && (
                <Button variant="primary" disabled={reason !== null} onClick={() => void connect()}>
                  Connect again
                </Button>
              )}
              {hasSignIn !== false && (
                <Button disabled={testing || reason !== null} onClick={() => void sendTest()}>
                  {testing ? "Sending test email…" : "Send test email"}
                </Button>
              )}
              <Button onClick={() => setConfirmDisconnect(true)}>Disconnect</Button>
              <Button disabled={reason !== null} onClick={() => void connect()}>
                Connect another account
              </Button>
            </>
          )}
        </div>
      )}
      {loaded && connection !== null && hasSignIn === false && !connecting && (
        <InlineAlert tone="warning">
          This computer's password store has no sign-in for this account. Connect again to send.
        </InlineAlert>
      )}
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {notice !== null && <InlineAlert tone="success">{notice}</InlineAlert>}

      <Dialog
        open={confirmDisconnect}
        title="Disconnect Outlook?"
        onClose={() => setConfirmDisconnect(false)}
        footer={
          <>
            <Button onClick={() => setConfirmDisconnect(false)}>Keep connected</Button>
            <Button variant="danger" onClick={() => void disconnect()}>
              Disconnect
            </Button>
          </>
        }
      >
        <p>
          {`Disconnect ${connection?.address ?? "this account"}? The sign-in is removed from this computer. Emails will open in your mail program instead.`}
        </p>
      </Dialog>
      <Dialog
        open={pendingId !== null}
        title="Change the application ID?"
        onClose={() => setPendingId(null)}
        footer={
          <>
            <Button onClick={() => setPendingId(null)}>Cancel</Button>
            <Button onClick={() => void saveClientId(false)}>Change, keep sign-ins</Button>
            <Button variant="danger" onClick={() => void saveClientId(true)}>
              Change and remove sign-ins
            </Button>
          </>
        }
      >
        <p>
          Connected accounts must connect again after the ID changes. Remove the sign-ins made with
          the old ID now?
        </p>
      </Dialog>
    </fieldset>
  );
}
