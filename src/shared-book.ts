/**
 * Shared-book contract: TS mirrors of the Rust serde types, invoke wrappers for
 * the `shared_book_*` commands, and pure status helpers. No SQL here.
 */
import { invoke } from "@tauri-apps/api/core";

/** Heartbeat older than this (seconds) makes a lock stale; mirrors Rust `STALE_AFTER_SECS`. */
export const STALE_AFTER_SECS = 600;

export interface LockInfo {
  version: number;
  lockId: string;
  computer: string;
  user: string;
  appVersion: string;
  pid: number;
  openedAtUnix: number;
  heartbeatAtUnix: number;
}

export type LocalCopyState =
  | { kind: "none" }
  | { kind: "clean" }
  | { kind: "unsaved"; sharedUnchanged: boolean; localModifiedUnix: number };

export interface SharedProbe {
  sharedPath: string;
  reachable: boolean;
  exists: boolean;
  lock: LockInfo | null;
  lockStale: boolean;
  lockIsOwnComputer: boolean;
  local: LocalCopyState;
  hasLocalCopy: boolean;
  openHere: boolean;
}

export type OpenIntent = "write" | "take_over" | "read_only" | "local_copy_read_only";
export type RecoveryChoice = "write_back_local" | "discard_local" | "keep_local" | "keep_shared";
export type SharedState =
  "saved" | "unsaved" | "read_only" | "lock_lost" | "share_unreachable" | "conflict";

export interface SharedBookStatus {
  mode: "local" | "shared";
  sharedPath: string | null;
  localPath: string | null;
  state: SharedState | null;
  lastWriteBackUnix: number | null;
  readOnlyReason: string | null;
  lockHolder: LockInfo | null;
  lastError: string | null;
  conflictCopyPath: string | null;
  conflictCopyReason: "unsaved_changes" | "shared_replaced" | null;
}

export interface SharedOpenResult {
  localPath: string;
  status: SharedBookStatus;
}

export async function probeSharedBook(path: string): Promise<SharedProbe> {
  return invoke<SharedProbe>("shared_book_probe", { path });
}

export async function openSharedBook(
  path: string,
  intent: OpenIntent,
  recovery?: RecoveryChoice,
): Promise<SharedOpenResult> {
  return invoke<SharedOpenResult>("shared_book_open", {
    path,
    intent,
    recovery: recovery ?? null,
  });
}

export async function sharedBookStatus(): Promise<SharedBookStatus> {
  return invoke<SharedBookStatus>("shared_book_status");
}

export async function saveSharedBook(): Promise<SharedBookStatus> {
  return invoke<SharedBookStatus>("shared_book_save");
}

export async function closeSharedBook(): Promise<SharedBookStatus> {
  return invoke<SharedBookStatus>("shared_book_close");
}

export async function moveBookToShared(targetDir: string): Promise<string> {
  return invoke<string>("move_book_to_shared", { targetDir });
}

/** Header status text for the book; `""` in local mode. */
export function statusLabel(status: SharedBookStatus, nowMs: number): string {
  if (status.mode === "local" || status.state === null) {
    return "";
  }
  switch (status.state) {
    case "saved": {
      if (status.lastWriteBackUnix === null) {
        return "Shared · not saved yet";
      }
      const seconds = nowMs / 1000 - status.lastWriteBackUnix;
      if (seconds < 60) {
        return "Shared · saved just now";
      }
      return `Shared · saved ${Math.floor(seconds / 60)} min ago`;
    }
    case "unsaved":
      return "Shared · unsaved changes";
    case "read_only":
      return status.readOnlyReason ? `Read-only — ${status.readOnlyReason}` : "Read-only";
    case "lock_lost":
      return "Lock lost — read-only";
    case "share_unreachable":
      return "Share unreachable — working locally";
    case "conflict":
      return "Conflict — not saved to the share";
  }
}

/** `<computer> (<user>), since <opened>, last seen N min ago`. */
export function describeLockHolder(lock: LockInfo, nowMs: number): string {
  const since = new Date(lock.openedAtUnix * 1000).toLocaleString();
  const minutes = Math.max(0, Math.floor((nowMs / 1000 - lock.heartbeatAtUnix) / 60));
  return `${lock.computer} (${lock.user}), since ${since}, last seen ${minutes} min ago`;
}

/** A lock is stale when its heartbeat is more than 600 s old. */
export function isLockStale(lock: LockInfo, nowMs: number): boolean {
  return nowMs / 1000 - lock.heartbeatAtUnix > STALE_AFTER_SECS;
}
