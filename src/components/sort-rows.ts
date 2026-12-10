export type SortDirection = "asc" | "desc";

function compareSameType(a: string | number, b: string | number): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

/**
 * Stable sort; nulls last and, for mixed value types, numbers before text in both
 * directions. The direction only reverses order within a type.
 */
export function sortRows<Row>(
  rows: Row[],
  sortValue: (row: Row) => string | number | null,
  direction: SortDirection,
): Row[] {
  const sign = direction === "asc" ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index, value: sortValue(row) }))
    .sort((x, y) => {
      if (x.value === null || y.value === null) {
        if (x.value === y.value) return x.index - y.index;
        return x.value === null ? 1 : -1;
      }
      if (typeof x.value !== typeof y.value) return typeof x.value === "number" ? -1 : 1;
      return sign * compareSameType(x.value, y.value) || x.index - y.index;
    })
    .map((entry) => entry.row);
}
