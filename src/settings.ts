/**
 * Typed access to persisted app settings, backed by `tauri-plugin-store`
 * (`settings.json` in the app data dir, e.g.
 * `~/.local/share/com.kdcllc.finapp/` on Linux). Settings survive restart;
 * the store file is created on first save.
 */
import { LazyStore } from "@tauri-apps/plugin-store";
import {
  DEFAULT_UI_PREFERENCES,
  normalizeUiPreferences,
  type UiPreferences,
} from "./ui-preferences";

export interface BackupPreferences {
  enabled: boolean;
  retention: number;
  intervalDays: number;
  lastBackupAt: string | null;
}

/** `local`: book opened in place; `shared`: book on a network share, worked on as a local copy. */
export type BookMode = "local" | "shared";

/** One signed-in Outlook account of a business. No token is ever kept here (they live in the OS password store). */
export interface OutlookConnection {
  connectionId: string;
  address: string;
  name: string | null;
  /** Alias of the account to send as; absent or null sends as the account itself. */
  sendAs?: string | null;
}

/** Outlook sending settings; read and written by `src/outlook.ts` under the `outlook` key. */
export interface OutlookSettings {
  clientId: string | null;
  /** Keyed by book path and business id (see `outlookKey`). */
  connections: Record<string, OutlookConnection>;
}

export interface AppSettings {
  /** Absolute path to the SQLite book file; null until first run completes. In shared mode, the shared `fin-app.db`. */
  bookPath: string | null;
  bookMode: BookMode;
  /** Last shared book this computer opened; kept when switching to a local book. */
  lastSharedPath: string | null;
  /**
   * Year the bills grid opens on; null means the current year. In an open book this value comes
   * from the book (`src/book-settings.ts`); the copy in `settings.json` is this computer's
   * fallback and the source of the one-time import into a book that has no settings yet.
   */
  defaultYear: number | null;
  /** Same rule as `defaultYear`: the book's value wins once a book is open. */
  backups: BackupPreferences;
  /**
   * Theme and density; `loadSettings` always fills it. In `settings.json` this is the cache of
   * the last theme seen, so the screens shown before a book opens (first run, shared-book
   * startup) use it; the open book's value wins.
   */
  ui?: UiPreferences;
  /** Outlook settings; `loadOutlookSettings` in `src/outlook.ts` reads them, so `loadSettings` leaves it unset. */
  outlook?: OutlookSettings;
  /** Minutes without activity before an encrypted book locks; 0 = never. Always filled by `loadSettings`. */
  idleLockMinutes?: number;
}

/** Idle-lock choices in minutes (0 = never). */
export const IDLE_LOCK_CHOICES: readonly number[] = [0, 1, 5, 15, 30, 60];
export const DEFAULT_IDLE_LOCK_MINUTES = 15;

/** A stored idle-lock value outside {@link IDLE_LOCK_CHOICES} reads as the default. */
export function normalizeIdleLockMinutes(value: unknown): number {
  return typeof value === "number" && IDLE_LOCK_CHOICES.includes(value)
    ? value
    : DEFAULT_IDLE_LOCK_MINUTES;
}

export const DEFAULT_BACKUPS: BackupPreferences = {
  enabled: true,
  retention: 20,
  intervalDays: 7,
  lastBackupAt: null,
};

const store = new LazyStore("settings.json");

/** Merge persisted backup fields with defaults; tolerates legacy `{ enabled }`-only stores. */
export function normalizeBackups(
  stored: Partial<BackupPreferences> | null | undefined,
): BackupPreferences {
  if (stored == null) {
    return { ...DEFAULT_BACKUPS };
  }
  return {
    enabled: stored.enabled ?? DEFAULT_BACKUPS.enabled,
    retention: stored.retention ?? DEFAULT_BACKUPS.retention,
    intervalDays: stored.intervalDays ?? DEFAULT_BACKUPS.intervalDays,
    lastBackupAt: stored.lastBackupAt ?? DEFAULT_BACKUPS.lastBackupAt,
  };
}

/** Keep a stored default year only when it is an integer in 1900-2200; otherwise null. */
function sanitizeDefaultYear(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1900 && value <= 2200
    ? value
    : null;
}

export async function loadSettings(): Promise<AppSettings> {
  const [bookPath, bookMode, lastSharedPath, defaultYear, backups, ui, idleLockMinutes] =
    await Promise.all([
      store.get<string>("bookPath"),
      store.get<string>("bookMode"),
      store.get<string>("lastSharedPath"),
      store.get<number>("defaultYear"),
      store.get<Partial<BackupPreferences>>("backups"),
      store.get<unknown>("ui"),
      store.get<unknown>("idleLockMinutes"),
    ]);
  return {
    bookPath: bookPath ?? null,
    bookMode: bookMode === "shared" ? "shared" : "local",
    lastSharedPath: lastSharedPath ?? (bookMode === "shared" ? (bookPath ?? null) : null),
    defaultYear: sanitizeDefaultYear(defaultYear),
    backups: normalizeBackups(backups),
    ui: ui == null ? { ...DEFAULT_UI_PREFERENCES } : normalizeUiPreferences(ui),
    idleLockMinutes: normalizeIdleLockMinutes(idleLockMinutes),
  };
}

/** Persist the given fields (null clears a field) and return fresh settings. */
export async function updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  // Legacy installs: remember the shared book before it can be cleared or switched away.
  if ((await store.get<string>("lastSharedPath")) == null) {
    const [oldMode, oldPath] = await Promise.all([
      store.get<string>("bookMode"),
      store.get<string>("bookPath"),
    ]);
    if (oldMode === "shared" && oldPath != null) await store.set("lastSharedPath", oldPath);
  }
  if (patch.bookPath !== undefined) {
    await setOrClear("bookPath", patch.bookPath);
  }
  if (patch.bookMode !== undefined) {
    await setOrClear("bookMode", patch.bookMode === "shared" ? "shared" : null);
  }
  if (patch.lastSharedPath !== undefined) {
    await setOrClear("lastSharedPath", patch.lastSharedPath);
  } else if (patch.bookMode === "shared") {
    // A shared book path becomes the last shared path; local never clears it.
    const path = patch.bookPath ?? (await store.get<string>("bookPath")) ?? null;
    if (path !== null) await store.set("lastSharedPath", path);
  }
  if (patch.defaultYear !== undefined) {
    await setOrClear("defaultYear", patch.defaultYear);
  }
  if (patch.backups !== undefined) {
    await store.set("backups", patch.backups);
  }
  if (patch.ui !== undefined) {
    await store.set("ui", normalizeUiPreferences(patch.ui));
  }
  if (patch.idleLockMinutes !== undefined) {
    await store.set("idleLockMinutes", normalizeIdleLockMinutes(patch.idleLockMinutes));
  }
  await store.save();
  return loadSettings();
}

async function setOrClear(key: string, value: string | number | null): Promise<void> {
  if (value === null) {
    await store.delete(key);
  } else {
    await store.set(key, value);
  }
}
