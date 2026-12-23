/** The Outlook account the letters go from: connect, disconnect, and where to set the app ID. */
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Card, InlineAlert, outlookErrorText } from "../../components";
import {
  connectOutlookAccount,
  loadOutlookSettings,
  outlookDisconnect,
  outlookModuleKey,
  saveOutlookConnection,
  toOutlookError,
} from "../../outlook";
import { loadSettings } from "../../settings";

export const MODULE_ID = "data-brokers";

export interface ModuleOutlookState {
  clientId: string | null;
  connection: { address: string; connectionId: string } | null;
}

export function DataBrokersOutlook({
  readOnly,
  onState,
}: {
  readOnly?: boolean;
  onState: (state: ModuleOutlookState) => void;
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
            ? { address: stored.address, connectionId: stored.connectionId }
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
      });
      await reload();
    } catch (e) {
      const err = toOutlookError(e);
      if (!goneRef.current && err.code !== "cancelled") setError(outlookErrorText(err));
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
            Letters are sent from <strong>{state.connection.address}</strong>.
          </p>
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
