import { useEffect, useRef, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";
import { SlidersHorizontal } from "lucide-react";

interface EntityFiltersProps {
  /** Number of filters that are on. */
  count: number;
  children: ReactNode;
}

/** The Filters button of a list header: looks like the other buttons and opens a small panel. */
export function EntityFilters({ count, children }: EntityFiltersProps) {
  const ref = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    function onPointerDown(event: MouseEvent) {
      const details = ref.current;
      if (details?.open && !details.contains(event.target as Node)) details.open = false;
    }
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, []);

  function onKeyDown(event: KeyboardEvent<HTMLDetailsElement>) {
    const details = ref.current;
    if (event.key !== "Escape" || !details?.open) return;
    event.preventDefault();
    event.stopPropagation();
    details.open = false;
    details.querySelector("summary")?.focus();
  }

  /** Tabbing out closes the panel, so it never covers the focused control. */
  function onBlur(event: FocusEvent<HTMLDetailsElement>) {
    const next = event.relatedTarget;
    if (next && !event.currentTarget.contains(next)) event.currentTarget.open = false;
  }

  return (
    <details ref={ref} className="entity-filters" onKeyDown={onKeyDown} onBlur={onBlur}>
      <summary className="ui-button ui-button--secondary ui-button--md ui-toolbar-button">
        <span className="ui-toolbar-button__icon" aria-hidden="true">
          <SlidersHorizontal size={16} />
        </span>
        <span className="ui-toolbar-button__label">
          {count > 0 ? `Filters (${count})` : "Filters"}
        </span>
      </summary>
      <div className="entity-filters__panel">{children}</div>
    </details>
  );
}
