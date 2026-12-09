import { useState } from "react";

export const COLUMN_STORAGE_KEY = "finapp.accounts.columns";

/** Columns the user may toggle; the Account name column is always shown. */
export const TOGGLEABLE_COLUMNS = [
  { id: "type", label: "Type" },
  { id: "subtype", label: "Subtype" },
  { id: "last4", label: "Last 4" },
  { id: "own", label: "Own balance" },
  { id: "total", label: "Total" },
  { id: "reconciled", label: "Reconciled" },
] as const;

export const DEFAULT_COLUMNS: string[] = ["type", "total", "reconciled"];

const KNOWN = TOGGLEABLE_COLUMNS.map((c) => c.id as string);

/** Keep known ids in canonical order; anything invalid falls back to the defaults. */
export function normalizeColumns(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_COLUMNS];
  const wanted = new Set(value.filter((v): v is string => typeof v === "string"));
  const next = KNOWN.filter((id) => wanted.has(id));
  return next.length === 0 ? [...DEFAULT_COLUMNS] : next;
}

function readStored(): string[] {
  try {
    const raw = window.localStorage.getItem(COLUMN_STORAGE_KEY);
    return raw === null ? [...DEFAULT_COLUMNS] : normalizeColumns(JSON.parse(raw));
  } catch {
    return [...DEFAULT_COLUMNS];
  }
}

/** Visible optional columns, persisted in localStorage (storage errors are ignored). */
export function useAccountColumns(): [string[], (next: string[]) => void] {
  const [visible, setVisible] = useState<string[]>(readStored);
  function update(next: string[]) {
    const normalized = normalizeColumns(next);
    setVisible(normalized);
    try {
      window.localStorage.setItem(COLUMN_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Persisting the choice is a convenience only.
    }
  }
  return [visible, update];
}
