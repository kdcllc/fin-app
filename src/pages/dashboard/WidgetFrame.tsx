/**
 * One dashboard widget. While customizing it shows its name and controls: drag to move (mouse; a
 * drop on the left half puts it before this widget, on the right half after it), or Move left /
 * right / up / down (keyboard and touch), Wider / Narrower and Hide.
 */
import { type DragEvent, type ReactNode, useLayoutEffect, useRef } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  EyeOff,
  GripVertical,
  Maximize2,
  Minimize2,
} from "lucide-react";
import { Button, IconButton } from "../../components";
import type { DropSide, LayoutItem, MoveDirection } from "./dashboard-layout";

const MOVES: Array<{ direction: MoveDirection; icon: ReactNode }> = [
  { direction: "left", icon: <ArrowLeft size={16} /> },
  { direction: "right", icon: <ArrowRight size={16} /> },
  { direction: "up", icon: <ArrowUp size={16} /> },
  { direction: "down", icon: <ArrowDown size={16} /> },
];

/** The grid is one column wide (the same breakpoint as dashboard.css), so widgets stack. */
function isSingleColumn(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(max-width: 960px)").matches;
}

/**
 * Which half of the widget a pointer is over: the left half is "before", the right "after". In the
 * single-column view widgets stack, so the top half is "before" and the bottom half "after".
 */
function sideOf(e: DragEvent): DropSide {
  const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
  if (isSingleColumn()) return e.clientY < box.top + box.height / 2 ? "before" : "after";
  return e.clientX < box.left + box.width / 2 ? "before" : "after";
}

export interface WidgetFrameProps {
  item: LayoutItem;
  label: string;
  /** Position among the shown widgets, from 0. */
  index: number;
  count: number;
  customizing: boolean;
  /** The dashboard's data is still loading: an empty body shows a small placeholder. */
  loading?: boolean;
  /** This widget is the current drop target, and on which side the dragged one would land. */
  dropSide: DropSide | null;
  /** Why each move is not possible (null = possible). */
  blocked: Record<MoveDirection, string | null>;
  onMove: (direction: MoveDirection) => void;
  onResize: () => void;
  onHide: () => void;
  onDragStart: () => void;
  onDragOver: (side: DropSide) => void;
  onDrop: (side: DropSide) => void;
  onDragEnd: () => void;
  children: ReactNode;
}

export function WidgetFrame({
  item,
  label,
  index,
  count,
  customizing,
  loading = false,
  dropSide,
  blocked,
  onMove,
  onResize,
  onHide,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  children,
}: WidgetFrameProps) {
  const wide = item.size === "full";
  const frameRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // A widget that renders nothing (a module card still loading, or with nothing to show) leaves no
  // empty slot. Emptiness is an explicit attribute, so no CSS :has() restyle is needed (WebKit does
  // not re-run it when the body fills later). Set only when the value changes.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    const body = bodyRef.current;
    if (!frame || !body) return;
    const sync = () => {
      const empty = body.childNodes.length === 0;
      if (empty !== frame.hasAttribute("data-empty")) {
        if (empty) frame.setAttribute("data-empty", "");
        else frame.removeAttribute("data-empty");
      }
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  // One structure in both modes (bar added in front), so switching keeps each widget's state.
  return (
    <div
      ref={frameRef}
      className={customizing ? "dash-widget dash-widget--editing" : "dash-widget"}
      data-size={item.size}
      data-loading={loading || undefined}
      data-widget={item.id}
      data-drop-side={(customizing && dropSide) || undefined}
      role={customizing ? "group" : undefined}
      aria-label={customizing ? `${label} widget, ${index + 1} of ${count}` : undefined}
      onDragOver={
        customizing
          ? (e: DragEvent) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              onDragOver(sideOf(e));
            }
          : undefined
      }
      onDrop={
        customizing
          ? (e: DragEvent) => {
              e.preventDefault();
              onDrop(sideOf(e));
            }
          : undefined
      }
    >
      {/* Only the bar drags, so the widget's own fields keep normal text selection. */}
      {customizing ? (
        <div
          className="dash-widget__bar"
          draggable
          onDragStart={(e: DragEvent) => {
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", item.id);
            onDragStart();
          }}
          onDragEnd={onDragEnd}
        >
          <GripVertical className="dash-widget__grip" size={16} aria-hidden={true} />
          <span className="dash-widget__name">{label}</span>
          {MOVES.map(({ direction, icon }) => {
            const reason = blocked[direction];
            const name = `Move ${label} ${direction}`;
            return (
              <Button
                key={direction}
                size="sm"
                variant="ghost"
                className="ui-icon-button"
                icon={icon}
                aria-label={name}
                title={reason === null ? name : `${name}: ${reason}`}
                data-move={direction}
                disabledReason={reason}
                onClick={() => onMove(direction)}
              />
            );
          })}
          <IconButton
            size="sm"
            label={wide ? `Make ${label} narrower` : `Make ${label} wider`}
            icon={wide ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            onClick={onResize}
          />
          <IconButton
            size="sm"
            label={`Hide ${label}`}
            icon={<EyeOff size={16} />}
            onClick={onHide}
          />
        </div>
      ) : null}
      {/* A preview while arranging: its buttons and fields do not react until Done. */}
      <div ref={bodyRef} className="dash-widget__body" inert={customizing || undefined}>
        {children}
      </div>
      {/* Shown by CSS only while the body is empty and the data loads (never when it has nothing).
          Visual only: the Dashboard page owns the one polite live region for loading. */}
      <p className="dash-widget__loading" aria-hidden="true">
        Loading…
      </p>
    </div>
  );
}
