/** Shared accessible combobox (WAI-ARIA): free text or select-only, grouped options, portal list. */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import { Check } from "lucide-react";
import { TextInput } from "./Field";

export interface ComboboxOption {
  id: number;
  label: string;
  hint?: string;
  group?: string;
}

export interface ComboboxProps {
  label: string;
  /** The field text. */
  value: string;
  onChange: (text: string) => void;
  onSelect?: (option: ComboboxOption) => void;
  options: ComboboxOption[];
  /** `free` keeps typed text; `select` reverts text that is not an option label. */
  mode?: "free" | "select";
  /** Absent = no create row. */
  onCreate?: (text: string) => void;
  /** Which way the list opens first. */
  placement?: "up" | "down";
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  autoFocus?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  emptyText?: string;
  title?: string;
  /** When given, only this option is marked current; absent = the option whose label equals `value`. */
  selectedId?: number | null;
  /** When false, typed text is compared with label and hint only. Default true. */
  searchGroups?: boolean;
}

export const COMBOBOX_MAX_OPTIONS = 200;
const MIN_LIST_WIDTH = 320;
const EDGE = 8;
const WANTED_HEIGHT = 260;

interface Row {
  kind: "option" | "create";
  option?: ComboboxOption;
}

function matches(option: ComboboxOption, words: string[], searchGroups: boolean): boolean {
  if (words.length === 0) return true;
  const group = searchGroups ? (option.group ?? "") : "";
  const hay = `${option.label} ${option.hint ?? ""} ${group}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

export function Combobox({
  label,
  value,
  onChange,
  onSelect,
  options,
  mode = "free",
  onCreate,
  placement = "down",
  disabled = false,
  invalid = false,
  describedBy,
  autoFocus,
  inputRef,
  emptyText = "No matches",
  title,
  selectedId,
  searchGroups = true,
}: ComboboxProps) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const [active, setActive] = useState(-1);
  const [pos, setPos] = useState<CSSProperties | null>(null);
  const [host, setHost] = useState<HTMLElement>(() => document.body);
  const wrapRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const mounted = useRef(false);
  const skipMouseUp = useRef(false);
  /** The last text sent by typing; a different `value` is a change from the parent. */
  const lastTyped = useRef<string | null>(null);
  const committed = useRef(value);

  useEffect(() => {
    // Focus during mount (autoFocus, a dialog's first control) must not open the list.
    const timer = setTimeout(() => {
      mounted.current = true;
    }, 0);
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (value !== lastTyped.current) committed.current = value;
    lastTyped.current = null;
  }, [value]);

  // Nothing is filtered while closed.
  const { shown, hidden, rows, createText } = useMemo(() => {
    if (!open) return { shown: [], hidden: 0, rows: [] as Row[], createText: null };
    const words = filtering
      ? value
          .toLowerCase()
          .split(/[\s:]+/)
          .filter(Boolean)
      : [];
    const all = options.filter((o) => matches(o, words, searchGroups));
    const capped = all.slice(0, COMBOBOX_MAX_OPTIONS);
    // Display order: ungrouped first, then groups in the order they first appear.
    const order: string[] = [];
    for (const o of capped)
      if (o.group !== undefined && !order.includes(o.group)) order.push(o.group);
    const cut = [
      ...capped.filter((o) => o.group === undefined),
      ...order.flatMap((g) => capped.filter((o) => o.group === g)),
    ];
    const text = value.trim();
    const canCreate =
      onCreate !== undefined &&
      text !== "" &&
      !options.some((o) => o.label.toLowerCase() === text.toLowerCase());
    const r: Row[] = cut.map((option) => ({ kind: "option" as const, option }));
    if (canCreate) r.push({ kind: "create" });
    return {
      shown: cut,
      hidden: all.length - cut.length,
      rows: r,
      createText: canCreate ? text : null,
    };
  }, [open, filtering, value, options, onCreate, searchGroups]);

  const activeIndex = Math.min(active, rows.length - 1);
  const groups = useMemo(() => {
    const order: string[] = [];
    for (const o of shown)
      if (o.group !== undefined && !order.includes(o.group)) order.push(o.group);
    return order;
  }, [shown]);

  const reposition = useCallback(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(Math.max(rect.width, MIN_LIST_WIDTH), vw - 2 * EDGE);
    const left = Math.max(EDGE, Math.min(rect.left, vw - width - EDGE));
    const below = vh - rect.bottom - EDGE;
    const above = rect.top - EDGE;
    const wantUp =
      placement === "up"
        ? !(above < WANTED_HEIGHT && below > above)
        : below < WANTED_HEIGHT && above > below;
    const room = Math.max(80, wantUp ? above : below);
    const style: CSSProperties = { position: "fixed", left, width, maxHeight: Math.min(room, 400) };
    if (wantUp) style.bottom = vh - rect.top + 2;
    else style.top = rect.bottom + 2;
    setPos(style);
  }, [placement]);

  useLayoutEffect(() => {
    if (!open) return;
    setHost((wrapRef.current?.closest("dialog") as HTMLElement | null) ?? document.body);
    reposition();
    const onScroll = (e: Event) => {
      if (listRef.current && e.target instanceof Node && listRef.current.contains(e.target)) return;
      reposition();
    };
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, reposition]);

  // A hidden page fires no blur on its focused field, and the list lives in a portal on the body,
  // so it would stay drawn over another page. Close it when the field becomes hidden.
  useEffect(() => {
    if (!open) return;
    const observer = new MutationObserver(() => {
      if (wrapRef.current?.closest("[hidden]")) close();
    });
    observer.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden"],
    });
    return () => observer.disconnect();
  }, [open]);

  // On opening, the current option scrolls into view.
  useEffect(() => {
    if (!open || filtering || pos === null) return;
    listRef.current?.querySelector("[data-current='true']")?.scrollIntoView?.({ block: "nearest" });
  }, [open, filtering, pos]);

  useEffect(() => {
    if (active >= 0)
      document.getElementById(`${listId}-${active}`)?.scrollIntoView?.({ block: "nearest" });
  }, [active, listId]);

  function openList() {
    if (disabled) return;
    setOpen(true);
  }

  function close() {
    setOpen(false);
    setActive(-1);
    setFiltering(false);
  }

  function exactMatches(text: string): ComboboxOption[] {
    const wanted = text.trim().toLowerCase();
    return wanted === "" ? [] : options.filter((o) => o.label.toLowerCase() === wanted);
  }

  /** Select mode: text that is not the chosen option goes back; on blur a unique exact label commits. */
  function revert(commitExact: boolean) {
    if (mode !== "select" || value === committed.current) return;
    const exact = commitExact ? exactMatches(value) : [];
    if (exact.length === 1) {
      committed.current = exact[0].label;
      lastTyped.current = null;
      onChange(exact[0].label);
      onSelect?.(exact[0]);
      return;
    }
    lastTyped.current = null;
    onChange(committed.current);
  }

  function choose(row: Row) {
    lastTyped.current = null;
    if (row.kind === "create") {
      if (createText !== null) onCreate?.(createText);
    } else if (row.option) {
      committed.current = row.option.label;
      onChange(row.option.label);
      onSelect?.(row.option);
    }
    close();
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (disabled) return;
    const key = event.key;
    if (key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      setActive(Math.min(rows.length - 1, activeIndex + 1));
    } else if (key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      setActive(Math.max(0, activeIndex - 1));
    } else if (key === "Enter" && open && activeIndex >= 0) {
      event.preventDefault();
      event.stopPropagation();
      choose(rows[activeIndex]);
    } else if (key === "Enter" && mode === "select" && value !== committed.current) {
      const exact = exactMatches(value);
      if (exact.length === 1) {
        event.preventDefault();
        event.stopPropagation();
        choose({ kind: "option", option: exact[0] });
      }
    } else if (key === "Escape") {
      if (open) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
      revert(false);
    } else if (key === "Tab" && open && activeIndex >= 0) {
      choose(rows[activeIndex]);
    }
  }

  const expanded = open && pos !== null;
  const indexOfId = new Map(shown.map((o, i) => [o.id, i]));
  const renderOption = (option: ComboboxOption) => {
    const index = indexOfId.get(option.id) ?? -1;
    const current = selectedId !== undefined ? option.id === selectedId : option.label === value;
    return (
      <li
        key={option.id}
        id={`${listId}-${index}`}
        role="option"
        aria-selected={index === activeIndex}
        data-current={current ? "true" : undefined}
        className={`ui-combobox__option${index === activeIndex ? " is-active" : ""}`}
        onMouseDown={(event) => {
          event.preventDefault();
          choose({ kind: "option", option });
        }}
      >
        <span className="ui-combobox__text">
          <span className="ui-combobox__label">{option.label}</span>
          {option.hint ? <span className="ui-combobox__hint">{option.hint}</span> : null}
        </span>
        {current ? <Check size={14} aria-hidden="true" className="ui-combobox__check" /> : null}
      </li>
    );
  };

  const ungrouped = shown.filter((o) => o.group === undefined);

  return (
    <div className="ui-combobox" ref={wrapRef}>
      <TextInput
        ref={inputRef}
        role="combobox"
        aria-label={label}
        aria-expanded={expanded}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-haspopup="listbox"
        aria-activedescendant={
          expanded && activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined
        }
        aria-invalid={invalid ? true : undefined}
        aria-describedby={describedBy}
        autoComplete="off"
        autoFocus={autoFocus}
        disabled={disabled}
        title={title}
        value={value}
        onChange={(event) => {
          lastTyped.current = event.target.value;
          onChange(event.target.value);
          setFiltering(true);
          setActive(-1);
          openList();
        }}
        onMouseDown={(event) => {
          skipMouseUp.current = document.activeElement !== event.currentTarget;
        }}
        onMouseUp={(event) => {
          // WebKit clears the selection on the mouseup of the focusing click.
          if (skipMouseUp.current) event.preventDefault();
          skipMouseUp.current = false;
        }}
        onFocus={(event) => {
          if (!mounted.current) return;
          openList();
          event.currentTarget.select();
        }}
        onClick={openList}
        onKeyDown={onKeyDown}
        onBlur={() => {
          close();
          revert(true);
        }}
      />
      {open &&
        createPortal(
          <div
            className="ui-combobox__popup"
            onMouseDown={(event) => event.preventDefault()}
            style={pos ?? { visibility: "hidden", position: "fixed" }}
          >
            <ul
              id={listId}
              ref={listRef}
              role="listbox"
              aria-label={`${label} suggestions`}
              className="ui-combobox__list"
            >
              {ungrouped.map(renderOption)}
              {groups.map((g) => (
                <li key={g} role="presentation" className="ui-combobox__group-item">
                  <ul role="group" aria-label={g} className="ui-combobox__group">
                    <li role="presentation" aria-hidden="true" className="ui-combobox__group-title">
                      {g}
                    </li>
                    {shown.filter((o) => o.group === g).map(renderOption)}
                  </ul>
                </li>
              ))}
              {createText !== null &&
                (() => {
                  const index = shown.length;
                  return (
                    <li
                      id={`${listId}-${index}`}
                      role="option"
                      aria-selected={index === activeIndex}
                      className={`ui-combobox__option ui-combobox__create${index === activeIndex ? " is-active" : ""}`}
                      onMouseDown={(event) => {
                        event.preventDefault();
                        choose({ kind: "create" });
                      }}
                    >
                      {`Create “${createText}”`}
                    </li>
                  );
                })()}
            </ul>
            {rows.length === 0 && <div className="ui-combobox__empty">{emptyText}</div>}
            {hidden > 0 && <div className="ui-combobox__more">{`${hidden} more, keep typing`}</div>}
          </div>,
          host,
        )}
    </div>
  );
}
