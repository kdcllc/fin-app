/**
 * Picks the active business for the Business pages. Lists active businesses, selects the default
 * one when nothing is chosen, and renders nothing when only one business exists. The choice lives
 * in the parent's component state only (nothing is persisted).
 *
 * `repos` is required in addition to the frozen `{ value, onChange }` pair: the picker reads the
 * business list through `src/core`.
 */
import { useEffect, useState, type ReactNode } from "react";
import { Field, InlineAlert, Select } from "../../../components";
import { listBusinesses, type Business, type Repositories } from "../../../core";

export interface BusinessPickerProps {
  repos: Repositories;
  value: number | null;
  onChange: (id: number) => void;
  /** Rendered once the list has loaded without error and is empty; nothing when absent. */
  emptyState?: ReactNode;
}

export function BusinessPicker({ repos, value, onChange, emptyState }: BusinessPickerProps) {
  const [businesses, setBusinesses] = useState<Business[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void listBusinesses(repos)
      .then((list) => {
        if (cancelled) return;
        setBusinesses(list);
        setLoadError(null);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setBusinesses([]);
        setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos]);

  const valid = businesses !== null && businesses.some((b) => b.id === value);
  const fallbackId =
    businesses === null || businesses.length === 0
      ? null
      : (businesses.find((b) => b.is_default) ?? businesses[0]).id;

  useEffect(() => {
    if (!valid && fallbackId !== null) onChange(fallbackId);
  }, [valid, fallbackId, onChange]);

  if (loadError !== null) {
    return <InlineAlert tone="error">{`Could not load businesses: ${loadError}`}</InlineAlert>;
  }
  if (businesses === null) return null;
  if (businesses.length === 0) return <>{emptyState ?? null}</>;
  if (businesses.length === 1) return null;

  return (
    <Field label="Business" className="business-picker">
      <Select
        value={valid && value !== null ? String(value) : ""}
        onChange={(event) => onChange(Number(event.target.value))}
      >
        {businesses.map((b) => (
          <option key={b.id} value={String(b.id)}>
            {b.name}
          </option>
        ))}
      </Select>
    </Field>
  );
}
