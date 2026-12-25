import { useRef, type KeyboardEvent, type ReactNode } from "react";
import { X } from "lucide-react";
import { IconButton } from "./Button";
import { cx } from "./cx";
import { tabId, tabPanelId } from "./tab-ids";

export interface TabItem {
  id: string;
  label: string;
  /** Decorative icon rendered before the label (hidden from assistive tech). */
  icon?: ReactNode;
  /** Show a close button. Ignored when `pinned`. */
  closable?: boolean;
  pinned?: boolean;
}

export interface TabsProps {
  "aria-label": string;
  /** Prefix for tab/panel ids; panels use `tabPanelId(idPrefix, tabId)`. */
  idPrefix: string;
  tabs: TabItem[];
  selectedId: string;
  onSelect: (id: string) => void;
  onClose?: (id: string) => void;
  className?: string;
  /** `vertical`: a stacked list (Up/Down move between tabs). Default `horizontal`. */
  orientation?: "horizontal" | "vertical";
}

export function Tabs({
  tabs,
  selectedId,
  onSelect,
  onClose,
  idPrefix,
  className,
  orientation = "horizontal",
  "aria-label": ariaLabel,
}: TabsProps) {
  const listRef = useRef<HTMLDivElement>(null);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const index = tabs.findIndex((t) => t.id === selectedId);
    if (index < 0) return;
    if (event.key === "Delete") {
      // Keyboard path for closing: the close button itself is not in the tab order.
      const current = tabs[index];
      if (current.closable === true && current.pinned !== true) {
        event.preventDefault();
        onClose?.(current.id);
      }
      return;
    }
    let next: number;
    const forward = orientation === "vertical" ? "ArrowDown" : "ArrowRight";
    const back = orientation === "vertical" ? "ArrowUp" : "ArrowLeft";
    if (event.key === forward) next = (index + 1) % tabs.length;
    else if (event.key === back) next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    const target = tabs[next];
    onSelect(target.id);
    listRef.current?.querySelector<HTMLElement>(`[id="${tabId(idPrefix, target.id)}"]`)?.focus();
  }

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel}
      aria-orientation={orientation}
      data-orientation={orientation}
      className={cx("ui-tabs", className)}
      onKeyDown={onKeyDown}
    >
      {tabs.map((tab) => {
        const selected = tab.id === selectedId;
        const closable = tab.closable === true && tab.pinned !== true;
        return (
          <div key={tab.id} className="ui-tab" data-selected={selected || undefined}>
            <button
              type="button"
              role="tab"
              id={tabId(idPrefix, tab.id)}
              aria-selected={selected}
              aria-controls={tabPanelId(idPrefix, tab.id)}
              tabIndex={selected ? 0 : -1}
              className="ui-tab__button"
              onClick={() => onSelect(tab.id)}
            >
              {tab.icon != null ? (
                <span className="ui-tab__icon" aria-hidden="true">
                  {tab.icon}
                </span>
              ) : null}
              {tab.label}
            </button>
            {closable ? (
              <IconButton
                size="sm"
                label={`Close ${tab.label}`}
                icon={<X size={14} />}
                tabIndex={-1}
                className="ui-tab__close"
                onClick={() => onClose?.(tab.id)}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export interface TabPanelProps {
  idPrefix: string;
  id: string;
  selected: boolean;
  /** Keep the children mounted (panel hidden) while not selected, so their state survives. Default false. */
  keepMounted?: boolean;
  children: ReactNode;
}

export function TabPanel({ idPrefix, id, selected, keepMounted = false, children }: TabPanelProps) {
  return (
    <div
      role="tabpanel"
      id={tabPanelId(idPrefix, id)}
      aria-labelledby={tabId(idPrefix, id)}
      hidden={!selected}
      className="ui-tabpanel"
    >
      {selected || keepMounted ? children : null}
    </div>
  );
}
