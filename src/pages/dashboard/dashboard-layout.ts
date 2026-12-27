/**
 * Dashboard layout: which widgets show, in what order and at what width. A UI preference kept
 * in localStorage (no SQL, no book data); unknown widgets are dropped and new ones are added in
 * their default place, so a saved layout survives app updates and module changes.
 */

export type WidgetSize = "half" | "full";

export interface LayoutItem {
  id: string;
  size: WidgetSize;
  hidden: boolean;
}

export interface WidgetInfo {
  id: string;
  label: string;
  defaultSize: WidgetSize;
  /** Hidden until the user adds it. */
  defaultHidden?: boolean;
}

export const LAYOUT_STORAGE_KEY = "finapp.dashboard.layout";

/** Normalize a saved layout against the widgets that exist now. */
export function normalizeLayout(saved: unknown, widgets: readonly WidgetInfo[]): LayoutItem[] {
  const known = new Map(widgets.map((w) => [w.id, w]));
  const out: LayoutItem[] = [];
  const seen = new Set<string>();
  if (Array.isArray(saved)) {
    for (const raw of saved) {
      if (typeof raw !== "object" || raw === null) continue;
      const item = raw as Record<string, unknown>;
      if (typeof item.id !== "string" || !known.has(item.id) || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push({
        id: item.id,
        size:
          item.size === "full" || item.size === "half"
            ? item.size
            : known.get(item.id)!.defaultSize,
        hidden: item.hidden === true,
      });
    }
  }
  // Widgets the saved layout does not know yet go after their default predecessor.
  widgets.forEach((w, index) => {
    if (seen.has(w.id)) return;
    const item: LayoutItem = { id: w.id, size: w.defaultSize, hidden: w.defaultHidden === true };
    const before = widgets
      .slice(0, index)
      .map((p) => out.findIndex((o) => o.id === p.id))
      .filter((i) => i >= 0);
    const at = before.length > 0 ? Math.max(...before) + 1 : 0;
    out.splice(at, 0, item);
    seen.add(w.id);
  });
  return out;
}

export function defaultLayout(widgets: readonly WidgetInfo[]): LayoutItem[] {
  return normalizeLayout(null, widgets);
}

/** The saved layout as stored (not normalized), or null when nothing usable is saved. */
export function readSavedLayout(): unknown {
  try {
    const raw = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    return raw === null ? null : JSON.parse(raw);
  } catch {
    return null;
  }
}

export function readLayout(widgets: readonly WidgetInfo[]): LayoutItem[] {
  return normalizeLayout(readSavedLayout(), widgets);
}

/**
 * The layout to save after a change: the normalized `next` plus the saved entries of widgets that
 * are not available now (a module that is not installed yet or any more), each kept right after
 * the entry that preceded it, so they are not lost and come back in their place.
 */
export function mergeSavedLayout(
  next: readonly LayoutItem[],
  saved: unknown,
  widgets: readonly WidgetInfo[],
): unknown[] {
  const out: unknown[] = [...next];
  if (!Array.isArray(saved)) return out;
  const known = new Set(widgets.map((w) => w.id));
  const idOf = (raw: unknown): string | null =>
    typeof raw === "object" && raw !== null && typeof (raw as { id?: unknown }).id === "string"
      ? (raw as { id: string }).id
      : null;
  let anchor: string | null = null;
  const placed = new Set(next.map((i) => i.id));
  for (const raw of saved) {
    const id = idOf(raw);
    if (id === null) continue;
    if (known.has(id)) {
      anchor = id;
      continue;
    }
    if (placed.has(id)) continue;
    placed.add(id);
    const at = anchor === null ? 0 : out.findIndex((o) => idOf(o) === anchor) + 1;
    out.splice(at, 0, raw);
    anchor = id;
  }
  return out;
}

export function writeLayout(layout: readonly unknown[]): void {
  try {
    window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(layout));
  } catch {
    // Not persisted; the layout still holds for this session.
  }
}

export function clearLayout(): void {
  try {
    window.localStorage.removeItem(LAYOUT_STORAGE_KEY);
  } catch {
    // Nothing saved to clear.
  }
}

/**
 * Move a widget among the shown widgets by `delta` places (hidden ones keep their slots).
 * Returns the same array when it cannot move.
 */
export function moveWidget(layout: readonly LayoutItem[], id: string, delta: -1 | 1): LayoutItem[] {
  const shown = layout.filter((i) => !i.hidden);
  const from = shown.findIndex((i) => i.id === id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= shown.length) return [...layout];
  return moveWidgetBefore(layout, id, delta < 0 ? shown[to].id : (shown[to + 1]?.id ?? null));
}

/** Put a widget right before `beforeId` (null = at the end). */
export function moveWidgetBefore(
  layout: readonly LayoutItem[],
  id: string,
  beforeId: string | null,
): LayoutItem[] {
  if (id === beforeId) return [...layout];
  const item = layout.find((i) => i.id === id);
  if (item === undefined) return [...layout];
  const rest = layout.filter((i) => i.id !== id);
  const at = beforeId === null ? rest.length : rest.findIndex((i) => i.id === beforeId);
  rest.splice(at < 0 ? rest.length : at, 0, item);
  return rest;
}

export function updateWidget(
  layout: readonly LayoutItem[],
  id: string,
  patch: Partial<Omit<LayoutItem, "id">>,
): LayoutItem[] {
  return layout.map((i) => (i.id === id ? { ...i, ...patch } : i));
}

export type MoveDirection = "left" | "right" | "up" | "down";
export type DropSide = "before" | "after";

export interface GridPosition {
  /** 0-based row and column (0 or 1) in the two-column flow. */
  row: number;
  col: number;
}

/**
 * Where each shown widget sits in the two-column grid: a full widget has a row to itself, half
 * widgets pair up in order (a half widget before a full one stays alone in its row).
 */
export function gridPositions(shown: readonly LayoutItem[]): Map<string, GridPosition> {
  const out = new Map<string, GridPosition>();
  let row = -1;
  let open = false;
  for (const item of shown) {
    if (item.size === "full") {
      row += 1;
      out.set(item.id, { row, col: 0 });
      open = false;
    } else if (open) {
      out.set(item.id, { row, col: 1 });
      open = false;
    } else {
      row += 1;
      out.set(item.id, { row, col: 0 });
      open = true;
    }
  }
  return out;
}

/** The widget a vertical move goes next to: same column in the row above or below. */
function verticalTarget(
  layout: readonly LayoutItem[],
  id: string,
  direction: "up" | "down",
): string | null {
  const shown = layout.filter((i) => !i.hidden);
  const positions = gridPositions(shown);
  const me = positions.get(id);
  const mine = shown.find((i) => i.id === id);
  if (me === undefined || mine === undefined) return null;
  const rowNumber = me.row + (direction === "up" ? -1 : 1);
  const inRow = shown.filter((i) => positions.get(i.id)?.row === rowNumber);
  if (inRow.length === 0) return null;
  if (mine.size === "full") return direction === "up" ? inRow[0].id : inRow[inRow.length - 1].id;
  return (inRow.find((i) => positions.get(i.id)?.col === me.col) ?? inRow[inRow.length - 1]).id;
}

/** Why a widget cannot move that way, or null when it can. */
export function moveBlockedReason(
  layout: readonly LayoutItem[],
  id: string,
  direction: MoveDirection,
): string | null {
  const shown = layout.filter((i) => !i.hidden);
  const index = shown.findIndex((i) => i.id === id);
  if (index < 0) return "This widget is hidden.";
  if (direction === "left") return index === 0 ? "Already first." : null;
  if (direction === "right") return index === shown.length - 1 ? "Already last." : null;
  if (verticalTarget(layout, id, direction) === null) {
    return direction === "up" ? "Already in the top row." : "Already in the bottom row.";
  }
  return null;
}

/** Put a widget right before or right after another shown widget. */
export function moveWidgetRelative(
  layout: readonly LayoutItem[],
  id: string,
  targetId: string,
  side: DropSide,
): LayoutItem[] {
  if (id === targetId) return [...layout];
  if (side === "before") return moveWidgetBefore(layout, id, targetId);
  const others = layout.filter((i) => !i.hidden && i.id !== id);
  const at = others.findIndex((i) => i.id === targetId);
  if (at < 0) return [...layout];
  return moveWidgetBefore(layout, id, others[at + 1]?.id ?? null);
}

/**
 * Move a widget one step: left/right one place in the order; up/down next to the widget in the
 * same column of the row above (before it) or below (after it). Returns a copy when it cannot move.
 */
export function moveWidgetDirection(
  layout: readonly LayoutItem[],
  id: string,
  direction: MoveDirection,
): LayoutItem[] {
  if (moveBlockedReason(layout, id, direction) !== null) return [...layout];
  if (direction === "left") return moveWidget(layout, id, -1);
  if (direction === "right") return moveWidget(layout, id, 1);
  const target = verticalTarget(layout, id, direction);
  if (target === null) return [...layout];
  return moveWidgetRelative(layout, id, target, direction === "up" ? "before" : "after");
}
