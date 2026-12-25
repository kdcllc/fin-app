/**
 * One dashboard widget. While customizing it shows its name and controls: drag to move (mouse),
 * or Move up / Move down (keyboard and touch), Wider / Narrower and Hide.
 */
import { type DragEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, EyeOff, GripVertical, Maximize2, Minimize2 } from "lucide-react";
import { IconButton } from "../../components";
import type { LayoutItem } from "./dashboard-layout";

export interface WidgetFrameProps {
  item: LayoutItem;
  label: string;
  /** Position among the shown widgets, from 0. */
  index: number;
  count: number;
  customizing: boolean;
  /** This widget is the current drop target. */
  dropTarget: boolean;
  onMove: (delta: -1 | 1) => void;
  onResize: () => void;
  onHide: () => void;
  onDragStart: () => void;
  onDragOver: () => void;
  onDrop: () => void;
  onDragEnd: () => void;
  children: ReactNode;
}

export function WidgetFrame({
  item,
  label,
  index,
  count,
  customizing,
  dropTarget,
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
  // One structure in both modes (bar added in front), so switching keeps each widget's state.
  return (
    <div
      className={customizing ? "dash-widget dash-widget--editing" : "dash-widget"}
      data-size={item.size}
      data-widget={item.id}
      data-drop-target={(customizing && dropTarget) || undefined}
      role={customizing ? "group" : undefined}
      aria-label={customizing ? `${label} widget, ${index + 1} of ${count}` : undefined}
      onDragOver={
        customizing
          ? (e: DragEvent) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              onDragOver();
            }
          : undefined
      }
      onDrop={
        customizing
          ? (e: DragEvent) => {
              e.preventDefault();
              onDrop();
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
          <IconButton
            size="sm"
            label={`Move ${label} up`}
            icon={<ArrowUp size={16} />}
            disabled={index === 0}
            onClick={() => onMove(-1)}
          />
          <IconButton
            size="sm"
            label={`Move ${label} down`}
            icon={<ArrowDown size={16} />}
            disabled={index === count - 1}
            onClick={() => onMove(1)}
          />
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
      <div className="dash-widget__body" inert={customizing || undefined}>
        {children}
      </div>
    </div>
  );
}
