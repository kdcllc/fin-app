/**
 * Tells open Invoices lists that an invoice changed in another tab (an invoice opened in its own
 * tab edits, records or deletes it while the list stays mounted in the pinned tab).
 */
/** `message`: a notice for the list to show, such as "Invoice 7 deleted.". */
type Listener = (message?: string) => void;

const listeners = new Set<Listener>();

/** Calls `listener` after every change; returns the unsubscribe function. */
export function onInvoicesChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyInvoicesChanged(message?: string): void {
  for (const listener of [...listeners]) listener(message);
}
