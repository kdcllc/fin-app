/**
 * Book-encryption contract: TS mirrors of the Rust serde types, invoke wrappers for the
 * `security_*` commands, the lock event and pure helpers. No SQL here.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

/** Event the backend emits when the book locks; mirrors Rust `LOCKED_EVENT`. */
export const LOCKED_EVENT = "security://locked";

/** Start of the error string when a `db_*` call hits an encrypted, locked book. */
export const BOOK_LOCKED_MESSAGE = "book is encrypted and locked";

export type CryptoErrorKind =
  | "wrong_secret"
  | "book_locked"
  | "header_missing"
  | "header_invalid"
  | "not_encrypted"
  | "already_encrypted"
  | "weak_passphrase"
  | "recovery_confirm_mismatch"
  | "other_computer_not_confirmed"
  | "setup_expired"
  | "not_unlocked"
  | "read_only"
  | "keychain"
  | "io"
  | "sql"
  | "migration_failed"
  | "app_too_old"
  | "not_implemented";

export interface CryptoError {
  kind: CryptoErrorKind;
  message: string;
}

export interface SecurityStatus {
  encrypted: boolean;
  headerFound: boolean;
  bookId: string | null;
  unlocked: boolean;
  deviceRemembered: boolean;
  convenienceCopy: boolean;
  convenienceEnabled: boolean;
  idleMinutes: number;
}

export interface PassphraseCheck {
  acceptable: boolean;
  /** zxcvbn score, 0 to 4. */
  score: number;
  feedback: string | null;
}

export interface SetupPrepared {
  setupId: string;
  bookId: string;
  /** 7 groups of 4 characters joined by `-`. */
  recoveryKey: string;
  /** Two distinct group indexes, each 0 to 6. */
  confirmIndexes: [number, number];
  createdUnix: number;
}

export interface EnableOptions {
  rememberDevice: boolean;
  convenienceCopy: boolean;
  otherComputerConfirmed: boolean;
}

export interface EnableResult {
  bookId: string;
  plaintextKeptAt: string;
  deviceRemembered: boolean;
  convenienceStored: boolean;
}

export type UnlockMethod =
  | { kind: "passphrase"; secret: string }
  | { kind: "recovery"; secret: string }
  | { kind: "convenience" };

export interface UnlockResult {
  bookId: string;
  mustSetNewPassphrase: boolean;
}

export type LockReason = "idle" | "os_lock" | "sleep" | "manual";

export interface LockedEvent {
  reason: LockReason;
}

// --- invoke wrappers (arg names match the Rust parameters in camelCase) ---

export async function checkPassphrase(passphrase: string): Promise<PassphraseCheck> {
  return invoke<PassphraseCheck>("security_check_passphrase", { passphrase });
}

export async function prepareSetup(path: string, passphrase: string): Promise<SetupPrepared> {
  return invoke<SetupPrepared>("security_prepare_setup", { path, passphrase });
}

export async function enableEncryption(
  setupId: string,
  confirmGroups: string[],
  options: EnableOptions,
): Promise<EnableResult> {
  return invoke<EnableResult>("security_enable", { setupId, confirmGroups, options });
}

export async function securityStatus(path: string): Promise<SecurityStatus> {
  return invoke<SecurityStatus>("security_status", { path });
}

export async function unlockBook(
  path: string,
  method: UnlockMethod,
  remember: boolean,
): Promise<UnlockResult> {
  return invoke<UnlockResult>("security_unlock", { path, method, remember });
}

export async function unlockWithDevice(path: string): Promise<UnlockResult | null> {
  return invoke<UnlockResult | null>("security_unlock_device", { path });
}

export async function setNewPassphrase(newPassphrase: string): Promise<void> {
  return invoke<void>("security_set_new_passphrase", { newPassphrase });
}

export async function changePassphrase(current: string, newPassphrase: string): Promise<void> {
  return invoke<void>("security_change_passphrase", { current, newPassphrase });
}

export async function setConvenience(enabled: boolean): Promise<void> {
  return invoke<void>("security_set_convenience", { enabled });
}

export async function lockBook(): Promise<void> {
  return invoke<void>("security_lock");
}

/** Tell the backend the user is active (resets the idle timer). */
export async function reportActivity(): Promise<void> {
  return invoke<void>("security_activity");
}

export async function setIdleMinutes(minutes: number): Promise<void> {
  return invoke<void>("security_set_idle_minutes", { minutes });
}

export async function forgetDevice(path: string, includeConvenience: boolean): Promise<void> {
  return invoke<void>("security_forget_device", { path, includeConvenience });
}

/** Listen for the book locking; resolves to the unlisten function. */
export function onLocked(handler: (event: LockedEvent) => void): Promise<UnlistenFn> {
  return listen<LockedEvent>(LOCKED_EVENT, (e) => handler(e.payload));
}

// --- helpers ---

function errorText(e: unknown): string {
  if (typeof e === "string") {
    return e;
  }
  if (e instanceof Error) {
    return e.message;
  }
  if (e !== null && typeof e === "object" && "message" in e) {
    const m = (e as { message?: unknown }).message;
    return typeof m === "string" ? m : "";
  }
  return "";
}

/** True when a `db_*` / open call failed because the book is encrypted and locked. */
export function isBookLockedError(e: unknown): boolean {
  return errorText(e).startsWith(BOOK_LOCKED_MESSAGE);
}

/** The `{ kind, message }` a `security_*` command rejected with, or `null` for anything else. */
export function parseCryptoError(e: unknown): CryptoError | null {
  if (e !== null && typeof e === "object") {
    const { kind, message } = e as { kind?: unknown; message?: unknown };
    if (typeof kind === "string" && typeof message === "string") {
      return { kind: kind as CryptoErrorKind, message };
    }
  }
  return null;
}

/** Normalize typed recovery-key input like Rust: no spaces or hyphens, upper case, I/L to 1, O to 0. */
export function normalizeRecoveryInput(input: string): string {
  return input
    .replace(/[\s-]+/g, "")
    .toUpperCase()
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
}

/** Show (partial) recovery-key input as groups of 4 joined by `-`. */
export function formatRecoveryKey(input: string): string {
  const normalized = normalizeRecoveryInput(input);
  const groups: string[] = [];
  for (let i = 0; i < normalized.length; i += 4) {
    groups.push(normalized.slice(i, i + 4));
  }
  return groups.join("-");
}
