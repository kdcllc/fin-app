import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { cx } from "./cx";

export interface OverflowMenuItem {
  label: string;
  onSelect: () => void;
  tone?: "danger";
  separatorBefore?: boolean;
  disabled?: boolean;
  /** Extra explanation, exposed as the item's tooltip/description only. */
  description?: string;
}

export interface OverflowMenuProps {
  /** Trigger text and accessible name (for example "More actions"). */
  label: string;
  items: OverflowMenuItem[];
  className?: string;
}

/** A button that opens a keyboard-operable action menu (arrows, Home/End, Escape, Tab). */
export function OverflowMenu({ label, items, className }: OverflowMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  function enabledItems(): HTMLButtonElement[] {
    const root = rootRef.current;
    if (!root) return [];
    return Array.from(root.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
  }

  function focusAt(index: "first" | "last" | number) {
    const list = enabledItems();
    if (list.length === 0) return;
    const i = index === "first" ? 0 : index === "last" ? list.length - 1 : index;
    list[(i + list.length) % list.length]?.focus();
  }

  useEffect(() => {
    if (!open) return;
    rootRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
    function onPointerDown(event: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  }

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const list = enabledItems();
    const current = list.indexOf(document.activeElement as HTMLButtonElement);
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusAt(current + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        focusAt(current < 0 ? -1 : current - 1);
        break;
      case "Home":
        event.preventDefault();
        focusAt("first");
        break;
      case "End":
        event.preventDefault();
        focusAt("last");
        break;
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        close(true);
        break;
      case "Tab":
        setOpen(false);
        break;
      default:
    }
  }

  return (
    <div ref={rootRef} className={cx("ui-overflow", className)}>
      <button
        ref={triggerRef}
        type="button"
        className="ui-button ui-button--secondary ui-button--md ui-overflow__trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {label}
        <span aria-hidden="true"> ▾</span>
      </button>
      {open ? (
        <div
          id={menuId}
          role="menu"
          aria-label={label}
          className="ui-overflow__menu"
          onKeyDown={onMenuKeyDown}
        >
          {items.map((item) => (
            <div key={item.label} role="none">
              {item.separatorBefore ? (
                <div role="separator" className="ui-overflow__separator" />
              ) : null}
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={item.disabled}
                title={item.description}
                className={cx(
                  "ui-overflow__item",
                  item.tone === "danger" && "ui-overflow__item--danger",
                )}
                onClick={() => {
                  close(false);
                  item.onSelect();
                }}
              >
                {item.label}
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
