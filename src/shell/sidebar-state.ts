/** Which sidebar groups are open: a UI preference kept in localStorage (no SQL, no book data). */

/** localStorage key of the open group labels; storage errors are ignored. */
export const OPEN_GROUPS_STORAGE_KEY = "finapp.sidebar.openGroups";

/** Groups open on first run; the others stay closed until clicked. */
export const DEFAULT_OPEN_GROUPS: readonly string[] = ["Overview", "Books"];

/** The saved open groups, or the defaults when nothing valid is saved. */
export function readOpenGroups(): Set<string> {
  try {
    const raw = window.localStorage.getItem(OPEN_GROUPS_STORAGE_KEY);
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return new Set(parsed.filter((v): v is string => typeof v === "string"));
      }
    }
  } catch {
    // Unavailable or corrupt storage: fall back to the defaults.
  }
  return new Set(DEFAULT_OPEN_GROUPS);
}

export function writeOpenGroups(open: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(OPEN_GROUPS_STORAGE_KEY, JSON.stringify([...open]));
  } catch {
    // Not persisted; the choice still holds for this session.
  }
}
