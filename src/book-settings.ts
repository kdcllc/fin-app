/**
 * Settings that travel with the book: default year, backup preferences (with the last backup
 * time) and theme/density. They live in the book (via `repos.bookSettings`), so
 * every computer that opens it sees the same values. Per-computer keys (book location, AI
 * assistant, window state, GnuCash import keys) stay in `settings.json`; the year, backups and
 * ui entries there are only the first-open import source and the pre-open theme cache.
 *
 * No SQL here. Reading never blocks an open: any failure (an old repo stub, a damaged value, a
 * store module without a helper) returns this computer's values unchanged and writes nothing.
 */
import type { Repositories } from "./core";
import {
  DEFAULT_UI_PREFERENCES,
  normalizeUiPreferences,
  type UiPreferences,
} from "./ui-preferences";
import { normalizeBackups, type AppSettings, type BackupPreferences } from "./settings";

/** The part of `AppSettings` that lives in the book. */
export interface BookValues {
  defaultYear: number | null;
  backups: BackupPreferences;
  ui: UiPreferences;
}

export type BookSettingsPatch = Partial<BookValues>;

const BOOK_KEYS = ["defaultYear", "backups", "ui"] as const;

/** Raised when a change to a book setting is refused because the book is read-only. */
export class BookReadOnlyError extends Error {
  constructor() {
    super("This book is read-only, so its settings (year, backups, appearance) can't be changed.");
    this.name = "BookReadOnlyError";
  }
}

/** True when the patch carries a key that is stored in the book. */
export function hasBookKeys(patch: Partial<AppSettings>): boolean {
  return BOOK_KEYS.some((key) => patch[key] !== undefined);
}

/** Split a settings patch into the book part and the per-computer part. */
export function splitSettingsPatch(patch: Partial<AppSettings>): {
  book: BookSettingsPatch;
  local: Partial<AppSettings>;
} {
  const { defaultYear, backups, ui, ...local } = patch;
  const book: BookSettingsPatch = {};
  if (defaultYear !== undefined) book.defaultYear = defaultYear;
  if (backups !== undefined) book.backups = backups;
  if (ui !== undefined) book.ui = ui;
  return { book, local };
}

function sanitizeYear(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1900 && value <= 2200
    ? value
    : null;
}

function valuesFrom(source: {
  defaultYear?: unknown;
  backups?: unknown;
  ui?: unknown;
}): BookValues {
  return {
    defaultYear: sanitizeYear(source.defaultYear),
    backups: normalizeBackups(source.backups as Partial<BackupPreferences> | null | undefined),
    ui: source.ui == null ? { ...DEFAULT_UI_PREFERENCES } : normalizeUiPreferences(source.ui),
  };
}

type LocalValues = Pick<AppSettings, "defaultYear" | "backups" | "ui">;

/**
 * The book's year, backups and appearance. The first time a writable book has no stored
 * settings, this computer's values are copied in once (with a marker) and returned. A
 * read-only book is never written: it returns its stored values, or this computer's.
 * Never throws; on any problem it returns `local` unchanged.
 */
export async function loadBookSettings(
  repos: Partial<Repositories>,
  local: LocalValues,
  options: { readOnly: boolean },
): Promise<BookValues> {
  try {
    const localValues = valuesFrom(local);
    const store = repos.bookSettings;
    if (store === undefined) return localValues;
    const stored = await store.getAll();
    const hasAny = BOOK_KEYS.some((k) => k in stored) || "importedFromComputer" in stored;
    if (!hasAny) {
      if (options.readOnly) return localValues;
      await store.setMany({
        defaultYear: localValues.defaultYear,
        backups: localValues.backups,
        ui: localValues.ui,
        importedFromComputer: new Date().toISOString(),
      });
      return localValues;
    }
    return valuesFrom(stored);
  } catch {
    try {
      return valuesFrom(local);
    } catch {
      return {
        defaultYear: local.defaultYear,
        backups: local.backups,
        ui: local.ui ?? { ...DEFAULT_UI_PREFERENCES },
      };
    }
  }
}

/**
 * Write the given book keys (only those present in `patch`). Returns false when this book has
 * no settings store (an old repo stub), so the caller keeps the value on this computer instead.
 * Throws `BookReadOnlyError` on a read-only book; nothing is written then.
 */
export async function saveBookSettings(
  repos: Partial<Repositories>,
  patch: BookSettingsPatch,
  options: { readOnly: boolean },
): Promise<boolean> {
  if (options.readOnly) throw new BookReadOnlyError();
  const store = repos.bookSettings;
  if (store === undefined) return false;
  const entries: Record<string, unknown> = {};
  if (patch.defaultYear !== undefined) entries.defaultYear = patch.defaultYear;
  if (patch.backups !== undefined) entries.backups = patch.backups;
  if (patch.ui !== undefined) entries.ui = normalizeUiPreferences(patch.ui);
  if (Object.keys(entries).length > 0) await store.setMany(entries);
  return true;
}

/**
 * This computer's settings with the book's year, backups and appearance laid over them.
 * `cacheUi` remembers the book's theme on this computer (for screens shown before a book is
 * open) when it differs from the cached one. Never throws.
 */
export async function mergeBookSettings(
  local: AppSettings,
  repos: Partial<Repositories>,
  options: { readOnly: boolean; cacheUi?: (ui: UiPreferences) => Promise<unknown> },
): Promise<AppSettings> {
  const book = await loadBookSettings(repos, local, options);
  const merged: AppSettings = { ...local, ...book };
  const cached = local.ui ?? DEFAULT_UI_PREFERENCES;
  if (
    options.cacheUi !== undefined &&
    (book.ui.theme !== cached.theme || book.ui.density !== cached.density)
  ) {
    try {
      await options.cacheUi(book.ui);
    } catch {
      // The cache is a convenience; a failed write must not fail the open.
    }
  }
  return merged;
}
