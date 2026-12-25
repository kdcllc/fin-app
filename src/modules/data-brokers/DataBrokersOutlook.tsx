/** The Outlook account the letters go from: connect, disconnect, and where to set the app ID. */
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Card, InlineAlert, OutlookAccountTools } from "../../components";
import {
  connectOutlookAccount,
  loadOutlookSettings,
  outlookDisconnect,
  outlookModuleKey,
  saveOutlookConnection,
  setOutlookSendAs,
  toOutlookError,
} from "../../outlook";
import { loadSettings } from "../../settings";
import { errorText } from "./labels";

export const MODULE_ID = "data-brokers";

export interface ModuleOutlookState {
  clientId: string | null;
  connection: { address: string; connectionId: string; sendAs: string | null } | null;
}

export function DataBrokersOutlook({
  readOnly,
  onState,
  needsReadSignIn,
}: {
  readOnly?: boolean;
  onState: (state: ModuleOutlookState) => void;
  /** The mailbox could not be read: ask for a new sign-in that includes reading mail. */
  needsReadSignIn?: boolean;
}) {
  const [state, setState] = useState<ModuleOutlookState | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const goneRef = useRef(false);
  const onStateRef = useRef(onState);
  useEffect(() => {
    onStateRef.current = onState;
  }, [onState]);

  const reload = useCallback(async () => {
    let next: ModuleOutlookState = { clientId: null, connection: null };
    let nextKey: string | null = null;
    try {
      const bookPath = (await loadSettings()).bookPath;
      const outlook = await loadOutlookSettings();
      nextKey = bookPath ? outlookModuleKey(bookPath, MODULE_ID) : null;
      const stored = nextKey === null ? undefined : outlook.connections[nextKey];
      next = {
        clientId: outlook.clientId,
        connection:
          stored && outlook.clientId
            ? {
                address: stored.address,
                connectionId: stored.connectionId,
                sendAs: stored.sendAs ?? null,
              }
            : null,
      };
    } catch {
      // A failed read means "not connected".
    }
    if (goneRef.current) return;
    setKey(nextKey);
    setState(next);
    onStateRef.current(next);
  }, []);

  useEffect(() => {
    goneRef.current = false;
    void Promise.resolve().then(reload);
    return () => {
      goneRef.current = true;
    };
  }, [reload]);

  async function connect() {
    if (state === null || key === null || state.clientId === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      await connectOutlookAccount({
        clientId: state.clientId,
        key,
        oldConnectionId: state.connection?.connectionId ?? null,
        isGone: () => goneRef.current,
        readMail: true,
      });
      await reload();
    } catch (e) {
      const err = toOutlookError(e);
      if (!goneRef.current && err.code !== "cancelled") setError(errorText(err));
    } finally {
      if (!goneRef.current) setBusy(false);
    }
  }

  async function disconnect() {
    if (state?.connection == null || key === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      await outlookDisconnect(state.connection.connectionId).catch(() => undefined);
      await saveOutlookConnection(key, null);
      await reload();
    } catch {
      if (!goneRef.current) setError("The account could not be disconnected.");
    } finally {
      if (!goneRef.current) setBusy(false);
    }
  }

  async function saveSendAs(value: string) {
    if (key === null) return;
    await setOutlookSendAs(key, value);
    await reload();
  }

  if (state === null) return null;
  return (
    <Card title="Outlook account">
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {state.clientId === null ? (
        <p>
          Letters are sent from your Outlook account. Set the application (client) ID in Business
          settings, Email tab, then connect here.
        </p>
      ) : state.connection === null ? (
        <>
          <p>No account connected. Letters are sent from the account you connect.</p>
          <Button onClick={() => void connect()} disabled={busy || readOnly === true}>
            {busy ? "Waiting for sign-in..." : "Connect Outlook"}
          </Button>
        </>
      ) : (
        <>
          <p>
            Letters are sent from{" "}
            <strong>{state.connection.sendAs ?? state.connection.address}</strong>
            {state.connection.sendAs ? <> (signed in as {state.connection.address})</> : null}.
          </p>
          {state.clientId !== null && (
            <OutlookAccountTools
              clientId={state.clientId}
              connectionId={state.connection.connectionId}
              address={state.connection.address}
              sendAs={state.connection.sendAs}
              onSaveSendAs={saveSendAs}
              disabled={busy || readOnly === true}
            />
          )}
          {needsReadSignIn === true && (
            <>
              <p>Sign in again so fin-app can read broker replies.</p>
              <Button onClick={() => void connect()} disabled={busy || readOnly === true}>
                {busy ? "Waiting for sign-in..." : "Sign in again"}
              </Button>
            </>
          )}
          <Button
            variant="secondary"
            onClick={() => void disconnect()}
            disabled={busy || readOnly === true}
          >
            Disconnect
          </Button>
        </>
      )}
    </Card>
  );
}
