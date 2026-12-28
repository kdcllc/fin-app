/** Typed invoke wrapper for the GnuCash writer command. */
import { invoke } from "@tauri-apps/api/core";
import type { PushPayload, PushResult } from "./core";

/** Push the payload's transactions into the SQLite GnuCash book at `path`. Rejects with a `PushRefusal`. */
export function gnucashPushTransactions(path: string, payload: PushPayload): Promise<PushResult> {
  return invoke<PushResult>("gnucash_push_transactions", { path, payload });
}
