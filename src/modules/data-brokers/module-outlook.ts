/** The data-brokers module's Outlook connection: one loader shared by every page that needs it. */
import { useEffect, useState } from "react";
import { connectOutlookAccount, loadOutlookSettings, outlookModuleKey } from "../../outlook";
import { loadSettings } from "../../settings";

export const MODULE_ID = "data-brokers";

export interface ModuleOutlookState {
  clientId: string | null;
  connection: { address: string; connectionId: string; sendAs: string | null } | null;
}

/** The module's stored Outlook connection and its settings key; a failed read means "not connected". */
export async function loadModuleOutlook(): Promise<{
  state: ModuleOutlookState;
  key: string | null;
}> {
  let state: ModuleOutlookState = { clientId: null, connection: null };
  let key: string | null = null;
  try {
    const bookPath = (await loadSettings()).bookPath;
    const outlook = await loadOutlookSettings();
    key = bookPath ? outlookModuleKey(bookPath, MODULE_ID) : null;
    const stored = key === null ? undefined : outlook.connections[key];
    state = {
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
  return { state, key };
}

/** The module's Outlook connection, loaded once (one shared loader for every page that needs it). */
export function useModuleOutlook(): [ModuleOutlookState, (next: ModuleOutlookState) => void] {
  const [state, setState] = useState<ModuleOutlookState>({ clientId: null, connection: null });
  useEffect(() => {
    let live = true;
    void loadModuleOutlook().then(({ state: next }) => {
      if (live) setState(next);
    });
    return () => {
      live = false;
    };
  }, []);
  return [state, setState];
}

/** Sign in again for the module's account (keeps reading permission); returns the new state. */
export async function reconnectModuleOutlook(): Promise<ModuleOutlookState> {
  const { state, key } = await loadModuleOutlook();
  if (state.clientId === null || key === null) throw new Error("not_connected");
  await connectOutlookAccount({
    clientId: state.clientId,
    key,
    oldConnectionId: state.connection?.connectionId ?? null,
    isGone: () => false,
    readMail: true,
  });
  return (await loadModuleOutlook()).state;
}
