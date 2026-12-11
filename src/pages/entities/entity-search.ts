import { periodBounds, type EntityPeriod } from "../../core";

/** Case- and accent-insensitive substring search helpers for the Manage Entities tabs. */

export function normalizeSearchText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

/** True when the (normalized) query is empty or is a substring of any haystack field. */
export function matchesSearch(query: string, fields: ReadonlyArray<string | null | undefined>) {
  const needle = normalizeSearchText(query);
  if (needle === "") return true;
  return fields.some((field) => field != null && normalizeSearchText(field).includes(needle));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function parts(iso: string): { year: number; label: string } {
  const [y, m, d] = iso.split("-").map(Number);
  return { year: y, label: `${MONTHS[m - 1] ?? "?"} ${d}` };
}

/** Human label of a period: "2026", "Jan 1 – Mar 31, 2026" or "All time". */
export function formatPeriodLabel(period: EntityPeriod): string {
  const { from, to } = periodBounds(period);
  if (from === null || to === null) return "All time";
  if (period.kind === "year") return String(period.year);
  const a = parts(from);
  const b = parts(to);
  return a.year === b.year
    ? `${a.label} – ${b.label}, ${b.year}`
    : `${a.label}, ${a.year} – ${b.label}, ${b.year}`;
}

/** Why a custom range cannot be queried, or null when it can. */
export function rangeError(from: string, to: string): string | null {
  if (from === "" || to === "") return "Enter both a from and a to date.";
  if (from > to) return "From date must not be after the to date.";
  return null;
}
