/** Accessible searchable multi-select: WAI-ARIA combobox with a multiselectable listbox and chips. */
import { useId, useMemo, useState, type KeyboardEvent } from "react";
import { X } from "lucide-react";
import { cx } from "./cx";

export interface MultiComboboxOption {
  value: string;
  label: string;
  hint?: string;
}

export interface MultiComboboxProps {
  label: string;
  options: MultiComboboxOption[];
  selected: string[];
  onChange: (next: string[]) => void;
  placeholder?: string;
  emptyText?: string;
  /** Labels for selected values that are not (or no longer) in `options`, so their chips stay readable. */
  chipLabels?: Readonly<Record<string, string>>;
  className?: string;
  /** Inert while true: the input and chip remove buttons are disabled and the list cannot open. */
  disabled?: boolean;
  /** Shows `label` as a visible field label above the control (default: hidden, as before). */
  showLabel?: boolean;
}

export function MultiCombobox({
  label,
  options,
  selected,
  onChange,
  placeholder,
  emptyText = "No matches",
  chipLabels,
  className,
  disabled = false,
  showLabel = false,
}: MultiComboboxProps) {
  const listId = useId();
  const inputId = `${listId}-input`;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);

  const filtered = useMemo(() => {
    const wanted = query.trim().toLowerCase();
    return wanted === ""
      ? options
      : options.filter(
          (o) =>
            o.label.toLowerCase().includes(wanted) || (o.hint ?? "").toLowerCase().includes(wanted),
        );
  }, [options, query]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const activeIndex = Math.min(active, filtered.length - 1);
  const activeId = open && activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined;

  function labelOf(value: string): string {
    return options.find((o) => o.value === value)?.label ?? chipLabels?.[value] ?? value;
  }

  function toggle(value: string) {
    onChange(selectedSet.has(value) ? selected.filter((v) => v !== value) : [...selected, value]);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (disabled) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      setActive(Math.min(filtered.length - 1, activeIndex + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setOpen(true);
      setActive(Math.max(0, activeIndex - 1));
    } else if (
      (event.key === "Enter" || (event.key === " " && query === "")) &&
      open &&
      activeIndex >= 0
    ) {
      event.preventDefault();
      event.stopPropagation();
      toggle(filtered[activeIndex].value);
    } else if (event.key === "Escape" && open) {
      event.stopPropagation();
      setOpen(false);
    } else if (event.key === "Backspace" && query === "" && selected.length > 0) {
      onChange(selected.slice(0, -1));
    }
  }

  return (
    <div
      className={cx("ui-multicombo", showLabel && "ui-field", className)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      {showLabel ? (
        <label htmlFor={inputId} className="ui-field__label">
          {label}
        </label>
      ) : null}
      <div className="ui-multicombo__control">
        {selected.map((value) => (
          <span key={value} className="ui-multicombo__chip">
            {labelOf(value)}
            <button
              type="button"
              className="ui-multicombo__chip-remove"
              aria-label={`Remove ${labelOf(value)}`}
              disabled={disabled}
              onClick={() => onChange(selected.filter((v) => v !== value))}
            >
              <X size={12} aria-hidden="true" />
            </button>
          </span>
        ))}
        <input
          type="text"
          role="combobox"
          className="ui-multicombo__input"
          id={inputId}
          aria-label={showLabel ? undefined : label}
          aria-expanded={open && !disabled}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          autoComplete="off"
          disabled={disabled}
          placeholder={placeholder}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setOpen(true);
            setActive(-1);
          }}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onKeyDown={onKeyDown}
        />
      </div>
      <ul
        id={listId}
        role="listbox"
        aria-multiselectable="true"
        aria-label={`${label} options`}
        className="ui-multicombo__list"
        hidden={!open || disabled}
      >
        {filtered.map((option, index) => (
          <li
            key={option.value}
            id={`${listId}-${index}`}
            role="option"
            aria-selected={selectedSet.has(option.value)}
            data-active={index === activeIndex ? "true" : undefined}
            className="ui-multicombo__option"
            onMouseDown={(event) => {
              event.preventDefault();
              if (disabled) return;
              toggle(option.value);
            }}
          >
            <span>{option.label}</span>
            {option.hint ? <span className="ui-multicombo__hint">{option.hint}</span> : null}
          </li>
        ))}
      </ul>
      {/* The live region is always present, so a change of its text is announced. */}
      <div aria-live="polite" aria-atomic="true">
        {open && !disabled && filtered.length === 0 ? (
          <div className="ui-multicombo__empty">{emptyText}</div>
        ) : null}
      </div>
    </div>
  );
}
