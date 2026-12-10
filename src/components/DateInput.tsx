import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import { IconButton } from "./Button";
import { cx } from "./cx";
import {
  WEEKDAY_LABELS,
  addDays,
  addMonths,
  clampIso,
  daysInMonth,
  formatLongDate,
  formatMonthYear,
  inRange,
  normalizeDateText,
  parseIso,
  todayIso,
  toIso,
  weekday,
  type YMD,
} from "./date-utils";

export interface DateInputProps {
  /** ISO `yyyy-mm-dd`, or "" for no date. */
  value: string;
  onChange: (iso: string) => void;
  id?: string;
  name?: string;
  "aria-label"?: string;
  "aria-invalid"?: boolean | "true" | "false";
  "aria-describedby"?: string;
  disabled?: boolean;
  required?: boolean;
  /** Inclusive lower bound (ISO). Unbounded when absent. */
  min?: string;
  /** Inclusive upper bound (ISO). Unbounded when absent. */
  max?: string;
  /** Applied to the wrapper element. */
  className?: string;
  placeholder?: string;
  autoFocus?: boolean;
}

const GAP = 4;
const EDGE = 8;
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * True once `text` can no longer become a valid date by typing more, so a partial
 * entry such as "2026-0" or "3/4/" is not announced as invalid mid-typing.
 */
function isCompleteEntry(text: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(text) ||
    /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(text) ||
    /[^\d/-]/.test(text) ||
    text.length > 10
  );
}

const monthKey = (y: number, m: number) =>
  `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`;

function setRef<T>(ref: React.ForwardedRef<T>, node: T | null) {
  if (typeof ref === "function") ref(node);
  else if (ref) ref.current = node;
}

export const DateInput = forwardRef<HTMLInputElement, DateInputProps>(function DateInput(
  {
    value,
    onChange,
    id,
    name,
    "aria-label": ariaLabel,
    "aria-invalid": ariaInvalid,
    "aria-describedby": ariaDescribedBy,
    disabled = false,
    required = false,
    min,
    max,
    className,
    placeholder = "yyyy-mm-dd",
    autoFocus,
  },
  ref,
) {
  const autoId = useId();
  const inputId = id ?? `${autoId}-input`;
  const popoverId = `${autoId}-popover`;
  const monthLabelId = `${autoId}-month`;

  const wrapperRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef(false);

  const [text, setText] = useState(value);
  const [prevValue, setPrevValue] = useState(value);
  if (value !== prevValue) {
    setPrevValue(value);
    setText(value);
  }

  const [open, setOpen] = useState(false);
  const [view, setView] = useState<{ y: number; m: number }>(() => {
    const ymd = parseIso(value) ?? parseIso(todayIso())!;
    return { y: ymd.y, m: ymd.m };
  });
  const [focusedIso, setFocusedIso] = useState(value);
  const [fieldLabel, setFieldLabel] = useState("");

  // A wrapping <Field> labels the input through `htmlFor`; mirror its text into the
  // calendar button name, and keep it in sync when the label text changes later.
  useEffect(() => {
    const label = Array.from(document.getElementsByTagName("label")).find(
      (el) => el.htmlFor === inputId,
    );
    const read = () => setFieldLabel(label?.textContent?.replace(/\s*\*$/, "").trim() ?? "");
    read();
    if (!label || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(read);
    observer.observe(label, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
  }, [inputId]);

  const trimmedText = text.trim();
  const parsedText = trimmedText === "" ? null : normalizeDateText(text);
  const textInvalid =
    trimmedText !== "" &&
    (parsedText === null ? isCompleteEntry(trimmedText) : !inRange(parsedText, min, max));

  function commit() {
    const trimmed = text.trim();
    if (trimmed === "") {
      setText("");
      if (value !== "") onChange("");
      return;
    }
    if (parsedText === null || !inRange(parsedText, min, max)) {
      setText(value); // revert to the last valid value
      return;
    }
    setText(parsedText);
    if (parsedText !== value) onChange(parsedText);
  }

  function onTextChange(next: string) {
    setText(next);
    if (next.trim() === "") {
      if (value !== "") onChange("");
      return;
    }
    if (ISO_RE.test(next) && next !== value && parseIso(next) && inRange(next, min, max)) {
      onChange(next);
    }
  }

  function openCalendar() {
    if (disabled) return;
    const committed = parsedText && inRange(parsedText, min, max) ? parsedText : value;
    const base = parseIso(committed) ? committed : clampIso(todayIso(), min, max);
    const ymd = parseIso(base) as YMD;
    setFocusedIso(base);
    setView({ y: ymd.y, m: ymd.m });
    pendingFocus.current = true;
    setOpen(true);
  }

  const closeCalendar = useCallback(() => setOpen(false), []);

  function select(iso: string) {
    setText(iso);
    if (iso !== value) onChange(iso);
    setOpen(false);
    inputRef.current?.focus();
  }

  function moveFocus(target: YMD) {
    const iso = clampIso(toIso(target), min, max);
    const ymd = parseIso(iso) as YMD;
    setFocusedIso(iso);
    setView({ y: ymd.y, m: ymd.m });
    pendingFocus.current = true;
  }

  function shiftMonth(delta: number) {
    setView((current) => {
      const next = addMonths({ ...current, d: 1 }, delta);
      return { y: next.y, m: next.m };
    });
  }

  // Close on pointerdown outside the field and popover.
  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: Event) {
      const target = event.target as Node | null;
      if (!target) return;
      if (wrapperRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("mousedown", onPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("mousedown", onPointerDown, true);
    };
  }, [open]);

  // Place the fixed popover under (or above) the anchor; follow scroll and resize.
  useLayoutEffect(() => {
    if (!open) return;
    function place() {
      const anchor = wrapperRef.current;
      const pop = popoverRef.current;
      if (!anchor || !pop) return;
      const rect = anchor.getBoundingClientRect();
      const height = pop.offsetHeight;
      const width = pop.offsetWidth;
      const below = window.innerHeight - rect.bottom;
      const flip = height > 0 && below < height + GAP && rect.top > below;
      const top = flip ? rect.top - height - GAP : rect.bottom + GAP;
      const left = Math.max(EDGE, Math.min(rect.left, window.innerWidth - width - EDGE));
      pop.style.setProperty("--ui-popover-top", `${Math.round(top)}px`);
      pop.style.setProperty("--ui-popover-left", `${Math.round(left)}px`);
      pop.dataset.placement = flip ? "top" : "bottom";
    }
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, view.y, view.m]);

  // Move focus into the grid after opening / keyboard navigation.
  useEffect(() => {
    if (!open || !pendingFocus.current) return;
    const target = popoverRef.current?.querySelector<HTMLElement>('button[tabindex="0"][data-iso]');
    if (target) {
      pendingFocus.current = false;
      target.focus();
    }
  }, [open, focusedIso, view.y, view.m]);

  function onWrapperBlur(event: FocusEvent<HTMLDivElement>) {
    const next = event.relatedTarget as Node | null;
    if (!open || !next) return; // null = focus went nowhere focusable; pointerdown handles clicks
    if (wrapperRef.current?.contains(next) || popoverRef.current?.contains(next)) return;
    setOpen(false);
  }

  function onWrapperKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!open) return;
    const inPopover = popoverRef.current?.contains(event.target as Node) ?? false;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation(); // never also close an enclosing dialog
      setOpen(false);
      inputRef.current?.focus();
    } else if (event.key === "Tab") {
      setOpen(false);
      if (inPopover) (event.shiftKey ? inputRef.current : buttonRef.current)?.focus();
    }
  }

  const today = todayIso();
  const monthStart: YMD = { y: view.y, m: view.m, d: 1 };
  const lead = weekday(monthStart);
  const count = daysInMonth(view.y, view.m);
  const key = monthKey(view.y, view.m);
  const dayIso = (d: number) => `${key}-${String(d).padStart(2, "0")}`;
  const tabbable =
    [focusedIso, value, today, dayIso(1)].find(
      (iso) => ISO_RE.test(iso) && iso.startsWith(key) && inRange(iso, min, max),
    ) ??
    Array.from({ length: count }, (_, i) => dayIso(i + 1)).find((iso) => inRange(iso, min, max));

  const cells: Array<number | null> = [
    ...Array.from({ length: lead }, () => null),
    ...Array.from({ length: count }, (_, i) => i + 1),
  ];
  while (cells.length % 7 !== 0) cells.push(null);
  const weeks = Array.from({ length: cells.length / 7 }, (_, i) => cells.slice(i * 7, i * 7 + 7));

  function onGridKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const iso = (event.target as HTMLElement).dataset?.iso;
    const current = iso ? parseIso(iso) : null;
    if (!current) return;
    let target: YMD;
    switch (event.key) {
      case "ArrowLeft":
        target = addDays(current, -1);
        break;
      case "ArrowRight":
        target = addDays(current, 1);
        break;
      case "ArrowUp":
        target = addDays(current, -7);
        break;
      case "ArrowDown":
        target = addDays(current, 7);
        break;
      case "PageUp":
        target = addMonths(current, -1);
        break;
      case "PageDown":
        target = addMonths(current, 1);
        break;
      case "Home":
        target = addDays(current, -weekday(current));
        break;
      case "End":
        target = addDays(current, 6 - weekday(current));
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        select(toIso(current));
        return;
      default:
        return;
    }
    event.preventDefault();
    moveFocus(target);
  }

  const labelText = ariaLabel ?? fieldLabel;
  const portalTarget = open ? (wrapperRef.current?.closest("dialog") ?? document.body) : null; // inside a modal <dialog> the rest of the page is inert, so portal into it

  return (
    <div
      ref={wrapperRef}
      className={cx("ui-date-input", className)}
      onBlur={onWrapperBlur}
      onKeyDown={onWrapperKeyDown}
    >
      <input
        ref={(node) => {
          inputRef.current = node;
          setRef(ref, node);
        }}
        type="text"
        inputMode="numeric"
        className="ui-input ui-date-input__field"
        id={inputId}
        name={name}
        value={text}
        placeholder={placeholder}
        disabled={disabled}
        required={required}
        autoFocus={autoFocus}
        autoComplete="off"
        aria-label={ariaLabel}
        aria-invalid={
          textInvalid || ariaInvalid === true || ariaInvalid === "true" ? true : undefined
        }
        aria-describedby={ariaDescribedBy}
        aria-required={required || undefined}
        aria-keyshortcuts="Alt+ArrowDown"
        onChange={(event) => onTextChange(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.altKey && event.key === "ArrowDown") {
            event.preventDefault();
            openCalendar();
          } else if (event.key === "Enter") {
            commit();
          }
        }}
      />
      <IconButton
        ref={buttonRef}
        className="ui-date-input__button"
        size="sm"
        label={labelText ? `Open calendar, ${labelText}` : "Open calendar"}
        icon={<CalendarDays size={16} />}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        // Not a tab stop: keyboard users open the calendar with Alt+ArrowDown from the
        // field (announced via aria-keyshortcuts), so Tab moves straight to the next field.
        tabIndex={-1}
        disabled={disabled}
        onClick={() => (open ? closeCalendar() : openCalendar())}
      />
      {portalTarget
        ? createPortal(
            <div
              ref={popoverRef}
              id={popoverId}
              role="dialog"
              aria-label={labelText ? `Choose date, ${labelText}` : "Choose date"}
              className="ui-date-popover"
            >
              <div className="ui-date-popover__header">
                <IconButton
                  size="sm"
                  label="Previous month"
                  icon={<ChevronLeft size={16} />}
                  onClick={() => shiftMonth(-1)}
                />
                <div id={monthLabelId} className="ui-date-popover__month" aria-live="polite">
                  {formatMonthYear(view.y, view.m)}
                </div>
                <IconButton
                  size="sm"
                  label="Next month"
                  icon={<ChevronRight size={16} />}
                  onClick={() => shiftMonth(1)}
                />
              </div>
              <div
                role="grid"
                aria-labelledby={monthLabelId}
                className="ui-date-popover__grid"
                onKeyDown={onGridKeyDown}
              >
                <div role="row" className="ui-date-popover__row">
                  {WEEKDAY_LABELS.map((day) => (
                    <div
                      key={day.long}
                      role="columnheader"
                      aria-label={day.long}
                      className="ui-date-popover__weekday"
                    >
                      {day.short}
                    </div>
                  ))}
                </div>
                {weeks.map((week, weekIndex) => (
                  <div key={weekIndex} role="row" className="ui-date-popover__row">
                    {week.map((day, dayIndex) => {
                      if (day === null) {
                        return <div key={dayIndex} role="gridcell" aria-hidden="true" />;
                      }
                      const iso = dayIso(day);
                      const selected = iso === value;
                      return (
                        <div key={dayIndex} role="gridcell" aria-selected={selected}>
                          <button
                            type="button"
                            data-iso={iso}
                            tabIndex={iso === tabbable ? 0 : -1}
                            disabled={!inRange(iso, min, max)}
                            aria-label={formatLongDate({ y: view.y, m: view.m, d: day })}
                            aria-current={iso === today ? "date" : undefined}
                            className={cx(
                              "ui-date-popover__day",
                              iso === today && "ui-date-popover__day--today",
                              selected && "ui-date-popover__day--selected",
                            )}
                            onClick={() => select(iso)}
                          >
                            {day}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>,
            portalTarget,
          )
        : null}
    </div>
  );
});
