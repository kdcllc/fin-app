import {
  forwardRef,
  useEffect,
  useRef,
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Button } from "./Button";
import { cx } from "./cx";

const ITEM_SELECTOR = "[data-toolbar-item]:not(:disabled)";

export interface ToolbarProps {
  "aria-label": string;
  children: ReactNode;
  className?: string;
}

function items(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(ITEM_SELECTOR));
}

function setRoving(root: HTMLElement, active: HTMLElement | undefined): void {
  for (const el of items(root)) el.tabIndex = el === active ? 0 : -1;
}

function syncStop(root: HTMLElement, stop: { current: HTMLElement | undefined }): void {
  const all = items(root);
  stop.current = stop.current && all.includes(stop.current) ? stop.current : all[0];
  setRoving(root, stop.current);
}

export function Toolbar({ children, className, "aria-label": ariaLabel }: ToolbarProps) {
  const ref = useRef<HTMLDivElement>(null);

  const stop = useRef<HTMLElement | undefined>(undefined);

  function activate(root: HTMLElement, active: HTMLElement | undefined) {
    stop.current = active;
    setRoving(root, active);
  }

  // Keep exactly one enabled item tabbable (roving tabindex): after every render, and when
  // items enable, disable, appear or disappear without the toolbar re-rendering.
  useEffect(() => {
    const root = ref.current;
    if (root) syncStop(root, stop);
  });

  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    // Only `disabled` and structure: our own tabindex writes are not observed.
    const observer = new MutationObserver(() => syncStop(root, stop));
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["disabled"],
    });
    return () => observer.disconnect();
  }, []);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const root = ref.current;
    if (!root) return;
    const all = items(root);
    const index = all.indexOf(document.activeElement as HTMLElement);
    if (index < 0) return;
    let next: number;
    if (event.key === "ArrowRight") next = (index + 1) % all.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + all.length) % all.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = all.length - 1;
    else return;
    event.preventDefault();
    activate(root, all[next]);
    all[next].focus();
  }

  function onFocus(event: React.FocusEvent<HTMLDivElement>) {
    const root = ref.current;
    const target = event.target as HTMLElement;
    if (root && target.hasAttribute("data-toolbar-item")) activate(root, target);
  }

  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label={ariaLabel}
      className={cx("ui-toolbar", className)}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
    >
      {children}
    </div>
  );
}

export interface ToolbarButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  "children"
> {
  label: string;
  icon?: ReactNode;
  /** Shown in the tooltip, e.g. "Ctrl+N". */
  shortcut?: string;
  variant?: "primary" | "secondary" | "danger";
}

export const ToolbarButton = forwardRef<HTMLButtonElement, ToolbarButtonProps>(
  function ToolbarButton(
    { label, icon, shortcut, variant = "secondary", className, title, ...rest },
    ref,
  ) {
    return (
      <Button
        {...rest}
        title={title ?? (shortcut ? `${label} (${shortcut})` : label)}
        ref={ref}
        variant={variant}
        data-toolbar-item=""
        className={cx("ui-toolbar-button", className)}
      >
        {icon ? (
          <span className="ui-toolbar-button__icon" aria-hidden="true">
            {icon}
          </span>
        ) : null}
        <span className="ui-toolbar-button__label">{label}</span>
      </Button>
    );
  },
);
