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

export function readLayout(widgets: readonly WidgetInfo[]): LayoutItem[] {
  try {
    const raw = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    return normalizeLayout(raw === null ? null : JSON.parse(raw), widgets);
  } catch {
    return defaultLayout(widgets);
  }
}

export function writeLayout(layout: readonly LayoutItem[]): void {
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
