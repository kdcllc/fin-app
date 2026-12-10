/** Case- and accent-insensitive substring search helpers for the Managed Entities tabs. */

export function normalizeSearchText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

/** True when the (normalized) query is empty or is a substring of any haystack field. */
export function matchesSearch(query: string, fields: ReadonlyArray<string | null | undefined>) {
  const needle = normalizeSearchText(query);
  if (needle === "") return true;
  return fields.some((field) => field != null && normalizeSearchText(field).includes(needle));
}
