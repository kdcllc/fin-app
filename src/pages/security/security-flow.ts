/**
 * Open and lock flow helpers for the security screens. Only the typed wrappers in
 * `src/book-security.ts` are called; no SQL and no secrets are kept here.
 */
import { useEffect, useState } from "react";
import {
  checkPassphrase,
  parseCryptoError,
  securityStatus,
  unlockWithDevice,
  type LockReason,
  type PassphraseCheck,
} from "../../book-security";

export type OpenDecision = "open" | "needs-unlock";

/**
 * Decides whether a book can be opened right now. A plain book, an unlocked book, or one this
 * computer remembers (device unlock) opens; anything else needs the unlock screen. When the
 * status cannot be read the open is attempted anyway: the backend refuses a locked book with a
 * "book is encrypted and locked" error, which routes to the unlock screen.
 */
export async function ensureUnlocked(path: string): Promise<OpenDecision> {
  let status;
  try {
    status = await securityStatus(path);
  } catch {
    return "open";
  }
  if (!status?.encrypted || status.unlocked) {
    return "open";
  }
  try {
    const result = await unlockWithDevice(path);
    return result ? "open" : "needs-unlock";
  } catch {
    return "needs-unlock";
  }
}

/** One line telling why the book locked. */
export function lockReasonText(reason: LockReason, idleMinutes: number): string {
  switch (reason) {
    case "idle":
      return idleMinutes === 1
        ? "Locked after 1 minute without activity"
        : `Locked after ${idleMinutes} minutes without activity`;
    case "os_lock":
      return "Locked because the computer was locked";
    case "sleep":
      return "Locked because the computer went to sleep";
    case "manual":
      return "Locked";
  }
}

/** Failed attempts before "Use recovery key" shows. */
export const ATTEMPTS_BEFORE_RECOVERY = 3;

/** True when the passphrase is acceptable and typed twice the same. */
export function passphraseReady(
  check: PassphraseCheck | null,
  value: string,
  confirm: string,
): boolean {
  return check !== null && check.acceptable && value !== "" && value === confirm;
}

/** Passphrase checks are debounced by this many milliseconds. */
export const PASSPHRASE_CHECK_DELAY_MS = 300;

/** Strength of the typed passphrase (debounced); `null` while empty or before the first answer. */
export function usePassphraseCheck(passphrase: string): PassphraseCheck | null {
  const [state, setState] = useState<{ value: string; check: PassphraseCheck } | null>(null);
  useEffect(() => {
    if (passphrase === "") {
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      checkPassphrase(passphrase)
        .then((check) => {
          if (!cancelled) setState({ value: passphrase, check });
        })
        .catch(() => {
          if (!cancelled) setState(null);
        });
    }, PASSPHRASE_CHECK_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [passphrase]);
  return passphrase !== "" && state?.value === passphrase ? state.check : null;
}

/** Plain-words text for a rejected security call. */
export function cryptoErrorText(e: unknown, fallback = "Something went wrong."): string {
  const parsed = parseCryptoError(e);
  if (parsed !== null) {
    return parsed.message !== "" ? parsed.message : fallback;
  }
  if (e instanceof Error && e.message !== "") return e.message;
  return typeof e === "string" && e !== "" ? e : fallback;
}
