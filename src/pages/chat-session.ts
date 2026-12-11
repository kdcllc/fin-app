/**
 * Tiny module-level memory of the Ask page's last active conversation and unsent draft, so closing
 * and reopening the Ask tab restores them. Keyed by book identity (the repositories object); a
 * different book clears it.
 */

export interface ChatMemory {
  /** The conversation that was open, or null for a new chat. */
  conversationId: number | null;
  /** The unsent draft in the composer. */
  draft: string;
  /** True while a turn was running (set when the page unmounts mid-turn). */
  inFlight?: boolean;
  /** Token of the running turn that owns this entry (see `nextTurnId`). */
  turn?: number;
}

let turnCounter = 0;

/** A fresh token identifying one turn, so a finished turn only updates its own entry. */
export function nextTurnId(): number {
  turnCounter += 1;
  return turnCounter;
}

let currentKey: unknown = null;
let memory: ChatMemory | null = null;

/** Remember the chat state for the book identified by `bookKey`. */
export function rememberChat(bookKey: unknown, state: ChatMemory): void {
  currentKey = bookKey;
  memory = { ...state };
}

/** The remembered state for this book; a different book clears the memory and returns null. */
export function recallChat(bookKey: unknown): ChatMemory | null {
  if (memory === null) return null;
  if (currentKey !== bookKey) {
    forgetChat();
    return null;
  }
  return { ...memory };
}

export function forgetChat(): void {
  currentKey = null;
  memory = null;
}
