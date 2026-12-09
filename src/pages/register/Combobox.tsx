/** A small accessible text combobox: free text with a filtered suggestion list. */
import { useId, useMemo, useState, type KeyboardEvent, type Ref } from "react";
import { TextInput } from "../../components";

export interface ComboboxOption {
  id: number;
  label: string;
}

export interface ComboboxProps {
  label: string;
  value: string;
  options: ComboboxOption[];
  onChange: (text: string) => void;
  /** Which way the suggestion list opens. */
  placement?: "up" | "down";
  invalid?: boolean;
  describedBy?: string;
  autoFocus?: boolean;
  inputRef?: Ref<HTMLInputElement>;
}

const MAX_SUGGESTIONS = 50;

export function Combobox({
  label,
  value,
  options,
  onChange,
  placement = "down",
  invalid = false,
  describedBy,
  autoFocus,
  inputRef,
}: ComboboxProps) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);

  const filtered = useMemo(() => {
    const wanted = value.trim().toLowerCase();
    const matches =
      wanted === "" ? options : options.filter((o) => o.label.toLowerCase().includes(wanted));
    return matches.slice(0, MAX_SUGGESTIONS);
  }, [options, value]);
  const showList = open && filtered.length > 0;
  const activeIndex = Math.min(active, filtered.length - 1);

  function choose(option: ComboboxOption) {
    onChange(option.label);
    setOpen(false);
    setActive(-1);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      setActive(Math.min(filtered.length - 1, activeIndex + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive(Math.max(0, activeIndex - 1));
    } else if (event.key === "Enter" && showList && activeIndex >= 0) {
      event.preventDefault();
      event.stopPropagation();
      choose(filtered[activeIndex]);
    } else if (event.key === "Escape" && showList) {
      event.stopPropagation();
      setOpen(false);
    } else if (event.key === "Tab" && showList && activeIndex >= 0) {
      choose(filtered[activeIndex]);
    }
  }

  return (
    <div className="register-combobox">
      <TextInput
        ref={inputRef}
        role="combobox"
        aria-label={label}
        aria-expanded={showList}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={
          showList && activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined
        }
        aria-invalid={invalid ? true : undefined}
        aria-describedby={describedBy}
        autoComplete="off"
        autoFocus={autoFocus}
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
          setOpen(true);
          setActive(-1);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => setOpen(false)}
      />
      {showList && (
        <ul
          id={listId}
          role="listbox"
          aria-label={`${label} suggestions`}
          className={`register-combobox__list register-combobox__list--${placement}`}
        >
          {filtered.map((option, index) => (
            <li
              key={option.id}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === activeIndex}
              className="register-combobox__option"
              onMouseDown={(event) => {
                event.preventDefault();
                choose(option);
              }}
            >
              {option.label}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
