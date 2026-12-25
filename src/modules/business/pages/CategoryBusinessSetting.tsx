/**
 * The Business module's per-category control (module slot `categorySettings`): a Select that
 * saves at once. Renders nothing for an account that is not a settable expense category.
 */
import { useCallback, useEffect, useState } from "react";
import { Field, InlineAlert, Select } from "../../../components";
import { useBookReadOnly } from "../../../book-access";
import {
  listBusinesses,
  listCategoryBusiness,
  setCategoryBusiness,
  type CategoryBusinessRow,
} from "../../../core";
import type { CategorySettingProps } from "../../types";
import {
  businessNames,
  choiceOptions,
  choiceToValue,
  rowLabel,
  valueToChoice,
  type BusinessNames,
} from "./category-business-label";

interface Loaded {
  rows: CategoryBusinessRow[];
  names: BusinessNames;
}

export function CategoryBusinessSetting({ repos, accountId, onChanged }: CategorySettingProps) {
  const readOnly = useBookReadOnly();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchAll = useCallback(async (): Promise<Loaded> => {
    const [rows, businesses] = await Promise.all([
      listCategoryBusiness(repos),
      listBusinesses(repos, { includeArchived: true }),
    ]);
    return { rows, names: businessNames(businesses) };
  }, [repos]);
  const load = useCallback(async () => setLoaded(await fetchAll()), [fetchAll]);

  useEffect(() => {
    let cancelled = false;
    fetchAll().then(
      (fresh) => {
        if (!cancelled) setLoaded(fresh);
      },
      (e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [fetchAll]);

  const row = loaded?.rows.find((r) => r.account_id === accountId) ?? null;
  if (loaded === null || row === null) {
    return error === null ? null : <InlineAlert tone="error">{error}</InlineAlert>;
  }

  const byId = new Map(loaded.rows.map((r) => [r.account_id, r]));
  const explanation = rowLabel(row, loaded.names, byId);
  const inherited = row.choice === "auto" && row.inherited_from !== null;

  const change = async (value: string) => {
    setError(null);
    try {
      await setCategoryBusiness(repos, [{ account_id: accountId, choice: valueToChoice(value) }]);
      await load();
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="category-business-setting">
      <Field label={`Business use of ${row.name}`} hint={inherited ? explanation : undefined}>
        <Select
          value={choiceToValue(row.choice)}
          disabled={readOnly}
          title={readOnly ? "This book is read-only." : undefined}
          onChange={(e) => void change(e.target.value)}
        >
          {choiceOptions(loaded.names, row.choice).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </Select>
      </Field>
      {error !== null ? <InlineAlert tone="error">{error}</InlineAlert> : null}
    </div>
  );
}
