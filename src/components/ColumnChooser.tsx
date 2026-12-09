import { useEffect, useId, useRef, useState } from "react";
import { Columns3 } from "lucide-react";
import { Button } from "./Button";
import { Checkbox } from "./Field";

export interface ChooserColumn {
  id: string;
  label: string;
}

export interface ColumnChooserProps {
  columns: ChooserColumn[];
  visible: string[];
  onChange: (visible: string[]) => void;
}

export function ColumnChooser({ columns, visible, onChange }: ColumnChooserProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  function toggle(id: string, checked: boolean) {
    const next = columns
      .map((c) => c.id)
      .filter((cid) => (cid === id ? checked : visible.includes(cid)));
    if (next.length === 0) return; // at least one column stays visible
    onChange(next);
  }

  return (
    <div
      ref={rootRef}
      className="ui-column-chooser"
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        if (open && next && !event.currentTarget.contains(next)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          setOpen(false);
          buttonRef.current?.focus();
        }
      }}
    >
      <Button
        ref={buttonRef}
        size="sm"
        icon={<Columns3 size={16} />}
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        Columns
      </Button>
      {open ? (
        <div
          id={menuId}
          role="group"
          aria-label="Visible columns"
          className="ui-column-chooser__menu"
        >
          {columns.map((col) => {
            const checked = visible.includes(col.id);
            return (
              <Checkbox
                key={col.id}
                label={col.label}
                checked={checked}
                disabled={checked && visible.length <= 1}
                onChange={(event) => toggle(col.id, event.target.checked)}
              />
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
