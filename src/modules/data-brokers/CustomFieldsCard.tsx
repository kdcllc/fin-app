/**
 * Custom fields of the letter templates: household-wide ones (Privacy settings) or one person's
 * (Family page). Each field has a label, a `{key}` (suggested from the label until edited) and a
 * value; core checks each one when it is saved and its message is shown on the row.
 */
import { useCallback, useEffect, useState } from "react";
import { Button, Card, Field, InlineAlert, TextInput } from "../../components";
import type { PrivacyCustomField, Repositories } from "../../core";
import { customKeyFromLabel, errorText } from "./labels";

interface Row {
  /** Stored id; null for a row not saved yet. */
  id: number | null;
  /** The key the row is stored under; null for a row not saved yet. */
  storedKey: string | null;
  label: string;
  key: string;
  /** Once the key is typed by hand it no longer follows the label. */
  keyEdited: boolean;
  value: string;
  error: string | null;
  saved: boolean;
}

const toRow = (f: PrivacyCustomField): Row => ({
  id: f.id,
  storedKey: f.key,
  label: f.label,
  key: f.key,
  keyEdited: true,
  value: f.value,
  error: null,
  saved: false,
});

const BLANK_ROW: Row = {
  id: null,
  storedKey: null,
  label: "",
  key: "",
  keyEdited: false,
  value: "",
  error: null,
  saved: false,
};

export interface CustomFieldsCardProps {
  repos: Repositories;
  /** The person whose fields these are; null for the household's. */
  memberId: number | null;
  title: string;
  hint: string;
  readOnly?: boolean;
  /** Called after a field is saved or deleted. */
  onChanged?: () => void;
}

export function CustomFieldsCard({
  repos,
  memberId,
  title,
  hint,
  readOnly = false,
  onChanged,
}: CustomFieldsCardProps) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const all = await repos.privacyCustomFields.list();
    return all.filter((f) => f.member_id === memberId).map(toRow);
  }, [repos, memberId]);

  useEffect(() => {
    let live = true;
    void load()
      .then((r) => {
        if (live) setRows(r);
      })
      .catch((e: unknown) => {
        if (live) setError(errorText(e));
      });
    return () => {
      live = false;
    };
  }, [load]);

  const patch = (i: number, p: Partial<Row>) =>
    setRows((current) =>
      current === null
        ? current
        : current.map((r, j) => (j === i ? { ...r, saved: false, ...p } : r)),
    );

  async function save(i: number) {
    const row = rows?.[i];
    if (row === undefined) return;
    try {
      const stored = await repos.privacyCustomFields.upsert({
        member_id: memberId,
        key: row.key.trim(),
        label: row.label,
        value: row.value,
      });
      // A changed key is a new field: the old one goes once the new one is stored.
      if (row.id !== null && row.id !== stored.id) await repos.privacyCustomFields.remove(row.id);
      const fresh = await load();
      // Other rows not saved yet stay as typed.
      setRows((current) => [
        ...fresh.map((r) => (r.id === stored.id ? { ...r, saved: true } : r)),
        ...(current ?? []).filter((r, j) => r.id === null && j !== i),
      ]);
      onChanged?.();
    } catch (e) {
      patch(i, { error: errorText(e) });
    }
  }

  async function remove(i: number) {
    const row = rows?.[i];
    if (row === undefined) return;
    if (row.id === null) {
      setRows((current) => (current === null ? current : current.filter((_, j) => j !== i)));
      return;
    }
    try {
      await repos.privacyCustomFields.remove(row.id);
      setRows(await load());
      onChanged?.();
    } catch (e) {
      patch(i, { error: errorText(e) });
    }
  }

  return (
    <Card title={title}>
      <div className="settings-stack">
        <p className="ui-field__hint">{hint}</p>
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
        {rows !== null && rows.length === 0 && <p>No custom fields yet.</p>}
        {rows?.map((row, i) => {
          const n = i + 1;
          return (
            <fieldset key={row.id ?? `new-${i}`} className="data-brokers-custom-field">
              <legend>{`Field ${n}`}</legend>
              <Field label={`Field ${n} label`}>
                <TextInput
                  value={row.label}
                  disabled={readOnly}
                  onChange={(e) =>
                    patch(i, {
                      label: e.target.value,
                      ...(row.keyEdited ? {} : { key: customKeyFromLabel(e.target.value) }),
                    })
                  }
                />
              </Field>
              <Field
                label={`Field ${n} key`}
                hint={row.key.trim() === "" ? undefined : `Use it as {${row.key.trim()}}.`}
              >
                <TextInput
                  value={row.key}
                  disabled={readOnly}
                  spellCheck={false}
                  onChange={(e) => patch(i, { key: e.target.value, keyEdited: true })}
                />
              </Field>
              <Field label={`Field ${n} value`}>
                <textarea
                  className="ui-input"
                  rows={2}
                  value={row.value}
                  disabled={readOnly}
                  onChange={(e) => patch(i, { value: e.target.value })}
                />
              </Field>
              {row.error !== null && <InlineAlert tone="error">{row.error}</InlineAlert>}
              {row.saved && <InlineAlert tone="success">Saved.</InlineAlert>}
              <div className="data-brokers-actions">
                <Button disabled={readOnly} onClick={() => void save(i)}>
                  {`Save field ${n}`}
                </Button>
                <Button disabled={readOnly} onClick={() => void remove(i)}>
                  {`Delete field ${n}`}
                </Button>
              </div>
            </fieldset>
          );
        })}
        <div className="settings-actions">
          <Button
            disabled={readOnly || rows === null}
            onClick={() =>
              setRows((current) => (current === null ? current : [...current, { ...BLANK_ROW }]))
            }
          >
            Add a custom field
          </Button>
        </div>
      </div>
    </Card>
  );
}
