/**
 * The Dashboard's widget grid and its Customize mode: show, hide, reorder (drag or arrows) and
 * resize widgets. The layout is saved on this computer (see dashboard-layout.ts).
 */
import { useState, type ReactNode } from "react";
import { Plus } from "lucide-react";
import { Button } from "../../components";
import { WidgetFrame } from "./WidgetFrame";
import {
  clearLayout,
  defaultLayout,
  moveWidget,
  moveWidgetBefore,
  readLayout,
  updateWidget,
  writeLayout,
  type LayoutItem,
  type WidgetInfo,
} from "./dashboard-layout";

export interface DashboardWidgetsProps {
  widgets: readonly WidgetInfo[];
  renderWidget: (id: string) => ReactNode;
  customizing: boolean;
  onDone: () => void;
}

export function DashboardWidgets({
  widgets,
  renderWidget,
  customizing,
  onDone,
}: DashboardWidgetsProps) {
  const [layout, setLayout] = useState<LayoutItem[]>(() => readLayout(widgets));
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropId, setDropId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const labelOf = (id: string) => widgets.find((w) => w.id === id)?.label ?? id;
  const shown = layout.filter((item) => !item.hidden);
  const hidden = layout.filter((item) => item.hidden);

  function change(next: LayoutItem[], message: string) {
    setLayout(next);
    writeLayout(next);
    setAnnouncement(message);
  }

  function positionText(next: LayoutItem[], id: string): string {
    const visible = next.filter((i) => !i.hidden);
    return `${labelOf(id)} moved to position ${visible.findIndex((i) => i.id === id) + 1} of ${visible.length}.`;
  }

  function moveBy(id: string, delta: -1 | 1) {
    const next = moveWidget(layout, id, delta);
    change(next, positionText(next, id));
  }

  function dropOn(targetId: string) {
    const dragged = dragId;
    setDragId(null);
    setDropId(null);
    if (dragged === null || dragged === targetId) return;
    const from = shown.findIndex((i) => i.id === dragged);
    const to = shown.findIndex((i) => i.id === targetId);
    // Dropping lower puts the widget after the target, dropping higher puts it before.
    const beforeId = from < to ? (shown[to + 1]?.id ?? null) : targetId;
    const next = moveWidgetBefore(layout, dragged, beforeId);
    change(next, positionText(next, dragged));
  }

  return (
    <>
      {customizing && (
        <section className="dash-customize" aria-label="Customize dashboard">
          <p className="dash-customize__help">
            Drag a widget by its bar, or use its arrows. Changes are saved on this computer.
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
            <Button
              onClick={() => {
                clearLayout();
                setLayout(defaultLayout(widgets));
                setAnnouncement("Dashboard reset to the default layout.");
              }}
            >
              Reset to default
            </Button>
            <Button variant="primary" onClick={onDone}>
              Done
            </Button>
          </div>
        </section>
      )}
      <p role="status" className="ui-visually-hidden">
        {announcement}
      </p>
      <div className="dash-grid" data-customizing={customizing || undefined}>
        {shown.map((item, index) => (
          <WidgetFrame
            key={item.id}
            item={item}
            label={labelOf(item.id)}
            index={index}
            count={shown.length}
            customizing={customizing}
            dropTarget={dropId === item.id && dragId !== item.id}
            onMove={(delta) => moveBy(item.id, delta)}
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
            onDragOver={() => setDropId(item.id)}
            onDrop={() => dropOn(item.id)}
            onDragEnd={() => {
              setDragId(null);
              setDropId(null);
            }}
          >
            {renderWidget(item.id)}
          </WidgetFrame>
        ))}
      </div>
    </>
  );
}
