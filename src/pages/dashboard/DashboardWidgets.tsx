/**
 * The Dashboard's widget grid and its Customize mode: show, hide, reorder (drag or arrows) and
 * resize widgets. The layout is saved on this computer (see dashboard-layout.ts).
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Plus } from "lucide-react";
import { Button, ConfirmDialog } from "../../components";
import { WidgetFrame } from "./WidgetFrame";
import {
  clearLayout,
  gridPositions,
  mergeSavedLayout,
  moveBlockedReason,
  moveWidgetDirection,
  moveWidgetRelative,
  normalizeLayout,
  readSavedLayout,
  updateWidget,
  writeLayout,
  type DropSide,
  type LayoutItem,
  type MoveDirection,
  type WidgetInfo,
} from "./dashboard-layout";

export interface DashboardWidgetsProps {
  widgets: readonly WidgetInfo[];
  renderWidget: (id: string) => ReactNode;
  customizing: boolean;
  /** The dashboard's data is still loading (empty widgets show a placeholder meanwhile). */
  loading?: boolean;
  onDone: () => void;
}

const DIRECTIONS: MoveDirection[] = ["left", "right", "up", "down"];

export function DashboardWidgets({
  widgets,
  renderWidget,
  customizing,
  loading = false,
  onDone,
}: DashboardWidgetsProps) {
  // The saved layout as stored; the layout shown is derived from it and the widgets that exist
  // now, so a widget that joins later (a module card once its install state is known) shows up
  // at its default place without touching storage, and one that leaves keeps its saved entry.
  const [saved, setSaved] = useState<unknown>(() => readSavedLayout());
  const layout = normalizeLayout(saved, widgets);
  const [dragId, setDragId] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; side: DropSide } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);
  const gridRef = useRef<HTMLDivElement>(null);
  const keepFocus = useRef<{ id: string; direction: MoveDirection } | null>(null);

  const labelOf = (id: string) => widgets.find((w) => w.id === id)?.label ?? id;
  const shown = layout.filter((item) => !item.hidden);
  const hidden = layout.filter((item) => item.hidden);

  // A moved widget's DOM node may be re-inserted, which drops focus: put it back on the same
  // button (or, when that one is now disabled at an edge, the first enabled move button).
  useLayoutEffect(() => {
    const target = keepFocus.current;
    if (target === null) return;
    keepFocus.current = null;
    const frame = Array.from(
      gridRef.current?.querySelectorAll<HTMLElement>("[data-widget]") ?? [],
    ).find((el) => el.dataset.widget === target.id);
    const buttons = Array.from(frame?.querySelectorAll<HTMLButtonElement>("[data-move]") ?? []);
    const same = buttons.find(
      (b) => b.dataset.move === target.direction && b.getAttribute("aria-disabled") !== "true",
    );
    (same ?? buttons.find((b) => b.getAttribute("aria-disabled") !== "true"))?.focus();
  });

  function change(next: LayoutItem[], message: string) {
    const merged = mergeSavedLayout(next, saved, widgets);
    setSaved(merged);
    writeLayout(merged);
    setAnnouncement(message);
  }

  function positionText(next: LayoutItem[], id: string): string {
    const visible = next.filter((i) => !i.hidden);
    const at = gridPositions(visible).get(id);
    return `${labelOf(id)} moved to position ${visible.findIndex((i) => i.id === id) + 1} of ${visible.length}, row ${(at?.row ?? 0) + 1}, column ${(at?.col ?? 0) + 1}.`;
  }

  function moveBy(id: string, direction: MoveDirection) {
    const next = moveWidgetDirection(layout, id, direction);
    keepFocus.current = { id, direction };
    change(next, positionText(next, id));
  }

  function dropOn(targetId: string, side: DropSide) {
    const dragged = dragId;
    setDragId(null);
    setDrop(null);
    if (dragged === null || dragged === targetId) return;
    const next = moveWidgetRelative(layout, dragged, targetId, side);
    change(next, positionText(next, dragged));
  }

  function blockedFor(id: string): Record<MoveDirection, string | null> {
    const out = {} as Record<MoveDirection, string | null>;
    for (const direction of DIRECTIONS) out[direction] = moveBlockedReason(layout, id, direction);
    return out;
  }

  return (
    <>
      {customizing && (
        <section className="dash-customize" aria-label="Customize dashboard">
          <p className="dash-customize__help">
            Drag a widget by its bar and drop it on the left half (it goes before) or the right half
            (it goes after) of another widget, or use its Move left, right, up and down buttons.
            Changes are saved on this computer.
          </p>
          {hidden.length > 0 && (
            <div className="dash-customize__hidden" role="group" aria-label="Hidden widgets">
              <span className="muted">Hidden:</span>
              {hidden.map((item) => (
                <Button
                  key={item.id}
                  size="sm"
                  icon={<Plus size={14} />}
                  aria-label={`Show ${labelOf(item.id)}`}
                  onClick={() =>
                    change(
                      updateWidget(layout, item.id, { hidden: false }),
                      `${labelOf(item.id)} shown.`,
                    )
                  }
                >
                  {labelOf(item.id)}
                </Button>
              ))}
            </div>
          )}
          <div className="dash-customize__actions">
            <Button onClick={() => setConfirmReset(true)}>Reset to default</Button>
            <Button variant="primary" onClick={onDone}>
              Done
            </Button>
          </div>
        </section>
      )}
      <ConfirmDialog
        open={confirmReset}
        title="Reset dashboard layout?"
        message="This puts every widget back in its default place and size and shows the hidden ones. Nothing is changed until you reset."
        confirmLabel="Reset"
        tone="danger"
        onCancel={() => setConfirmReset(false)}
        onConfirm={() => {
          clearLayout();
          setSaved(null);
          setConfirmReset(false);
          setAnnouncement("Dashboard reset to the default layout.");
        }}
      />
      {/* The Dashboard's one polite live region, mounted from the first render: it says the data is
          loading, and later what a layout change did. The tiles' placeholders are visual only. */}
      <p role="status" className="ui-visually-hidden">
        {loading ? "Loading dashboard…" : announcement}
      </p>
      <div className="dash-grid" ref={gridRef} data-customizing={customizing || undefined}>
        {shown.map((item, index) => (
          <WidgetFrame
            key={item.id}
            item={item}
            label={labelOf(item.id)}
            index={index}
            count={shown.length}
            customizing={customizing}
            loading={loading}
            dropSide={drop?.id === item.id && dragId !== item.id ? drop.side : null}
            blocked={blockedFor(item.id)}
            onMove={(direction) => moveBy(item.id, direction)}
            onResize={() =>
              change(
                updateWidget(layout, item.id, { size: item.size === "full" ? "half" : "full" }),
                `${labelOf(item.id)} is now ${item.size === "full" ? "half" : "full"} width.`,
              )
            }
            onHide={() =>
              change(updateWidget(layout, item.id, { hidden: true }), `${labelOf(item.id)} hidden.`)
            }
            onDragStart={() => setDragId(item.id)}
            onDragOver={(side) => setDrop({ id: item.id, side })}
            onDrop={(side) => dropOn(item.id, side)}
            onDragEnd={() => {
              setDragId(null);
              setDrop(null);
            }}
          >
            {renderWidget(item.id)}
          </WidgetFrame>
        ))}
      </div>
    </>
  );
}
