import { useId, useRef, useState, type KeyboardEvent } from "react";
import type { EntityPeriod } from "../../core";
import { DateInput, Select } from "../../components";
import { rangeError } from "./entity-search";

type Mode = "this" | "year" | "range" | "all";

const MODES: Array<{ id: Mode; label: string }> = [
  { id: "this", label: "This year" },
  { id: "year", label: "Year" },
  { id: "range", label: "Custom range" },
  { id: "all", label: "All time" },
];

interface EntityPeriodControlProps {
  currentYear: number;
  /** Years with transactions (newest first); the current year is added when missing. */
  years: number[];
  /** The period currently applied by the page; "all" set from outside moves the control there. */
  period: EntityPeriod;
  /** Called only with a queryable period. */
  onChange: (period: EntityPeriod) => void;
}

export function EntityPeriodControl({
  currentYear,
  years,
  period,
  onChange,
}: EntityPeriodControlProps) {
  const groupId = useId();
  const [mode, setMode] = useState<Mode>("this");
  const yearOptions = years.includes(currentYear) ? years : [currentYear, ...years];
  const [year, setYear] = useState<number>(
    () => years.find((y) => y !== currentYear) ?? currentYear,
  );
  const [from, setFrom] = useState(`${currentYear}-01-01`);
  const [to, setTo] = useState(`${currentYear}-12-31`);
  const refs = useRef<Record<Mode, HTMLButtonElement | null>>({
    this: null,
    year: null,
    range: null,
    all: null,
  });
  const error = mode === "range" ? rangeError(from, to) : null;

  /** Applies a selection; reports it only when it is queryable. */
  function select(nextMode: Mode, next = { year, from, to }) {
    setMode(nextMode);
    if (nextMode === "this") onChange({ kind: "year", year: currentYear });
    else if (nextMode === "year") onChange({ kind: "year", year: next.year });
    else if (nextMode === "all") onChange({ kind: "all" });
    else if (rangeError(next.from, next.to) === null) {
      onChange({ kind: "range", from: next.from, to: next.to });
    }
  }

  // An "all time" period set from outside (the empty-state button) moves the control there.
  const isAll = period.kind === "all";
  const [wasAll, setWasAll] = useState(isAll);
  if (isAll !== wasAll) {
    setWasAll(isAll);
    if (isAll) setMode("all");
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const step =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : 0;
    if (step === 0) return;
    event.preventDefault();
    const index = MODES.findIndex((m) => m.id === mode);
    const next = MODES[(index + step + MODES.length) % MODES.length].id;
    select(next);
    refs.current[next]?.focus();
  }

  return (
    <div className="entity-period">
      <div
        role="radiogroup"
        aria-label="Period"
        className="entity-period__group"
        onKeyDown={onKeyDown}
      >
        {MODES.map((m) => (
          <button
            key={m.id}
            ref={(node) => {
              refs.current[m.id] = node;
            }}
            type="button"
            role="radio"
            aria-checked={mode === m.id}
            tabIndex={mode === m.id ? 0 : -1}
            className={`entity-period__option${mode === m.id ? " entity-period__option--on" : ""}`}
            onClick={() => select(m.id)}
          >
            {m.label}
          </button>
        ))}
      </div>
      {mode === "year" && (
        <Select
          aria-label="Year"
          value={year}
          onChange={(event) => {
            const next = Number(event.currentTarget.value);
            setYear(next);
            select("year", { year: next, from, to });
          }}
        >
          {yearOptions.map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </Select>
      )}
      {mode === "range" && (
        <div className="entity-period__range">
          <DateInput
            value={from}
            onChange={(iso) => {
              setFrom(iso);
              select("range", { year, from: iso, to });
            }}
            aria-label="From date"
            aria-invalid={error !== null}
            aria-describedby={error ? `${groupId}-err` : undefined}
          />
          <span aria-hidden="true">–</span>
          <DateInput
            value={to}
            onChange={(iso) => {
              setTo(iso);
              select("range", { year, from, to: iso });
            }}
            aria-label="To date"
            aria-invalid={error !== null}
            aria-describedby={error ? `${groupId}-err` : undefined}
          />
        </div>
      )}
      {error && (
        <p id={`${groupId}-err`} role="alert" className="entity-period__error">
          {error}
        </p>
      )}
    </div>
  );
}
