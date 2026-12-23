/** Settings section: residence state, letter wording and daily cap; links to Family. */
import { useEffect, useState } from "react";
import { Button, Card, Field, InlineAlert, Select, TextInput } from "../../components";
import { MAX_DAILY_CAP, MIN_DAILY_CAP, checkWording, type PrivacySettings } from "../../core";
import type { ModuleSlotProps } from "../types";
import { US_STATES, errorText } from "./labels";

export function DataBrokersSettingsCard({ repos, onOpenPage }: ModuleSlotProps) {
  const [settings, setSettings] = useState<PrivacySettings | null>(null);
  const [cap, setCap] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (repos === undefined) return;
    void repos.privacySettings
      .get()
      .then((s) => {
        setSettings(s);
        setCap(String(s.daily_cap));
      })
      .catch((e: unknown) => setError(errorText(e)));
  }, [repos]);

  if (repos === undefined || settings === null) {
    return (
      <Card title="Data brokers">
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      </Card>
    );
  }

  const wording = checkWording(settings.letter_intro, settings.letter_closing);
  const patch = (p: Partial<PrivacySettings>) => {
    setSaved(false);
    setSettings({ ...settings, ...p });
  };

  const save = async () => {
    setError(null);
    setSaved(false);
    try {
      const next = await repos.privacySettings.save({ ...settings, daily_cap: Number(cap) });
      setSettings(next);
      setCap(String(next.daily_cap));
      setSaved(true);
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <Card title="Data brokers">
      <div className="settings-stack">
        <Field label="State of residence">
          <Select
            value={settings.residence_state ?? ""}
            onChange={(e) =>
              patch({ residence_state: e.target.value === "" ? null : e.target.value })
            }
          >
            <option value="">Not set</option>
            {US_STATES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Letter intro" hint="Optional sentence added after the fixed opener.">
          <textarea
            className="ui-input"
            rows={3}
            value={settings.letter_intro ?? ""}
            onChange={(e) => patch({ letter_intro: e.target.value })}
          />
        </Field>
        <Field label="Letter closing" hint="Optional sentence added before the signature.">
          <textarea
            className="ui-input"
            rows={3}
            value={settings.letter_closing ?? ""}
            onChange={(e) => patch({ letter_closing: e.target.value })}
          />
        </Field>
        {wording.errors.map((m) => (
          <InlineAlert key={m} tone="warning">
            {m}
          </InlineAlert>
        ))}
        <Field label="Letters per day">
          <TextInput
            type="number"
            min={MIN_DAILY_CAP}
            max={MAX_DAILY_CAP}
            value={cap}
            onChange={(e) => {
              setSaved(false);
              setCap(e.target.value);
            }}
          />
        </Field>
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
        {saved && <InlineAlert tone="success">Saved.</InlineAlert>}
        <div className="settings-actions">
          <Button variant="primary" onClick={() => void save()}>
            Save
          </Button>
          {onOpenPage !== undefined && (
            <Button onClick={() => onOpenPage("data-brokers-family")}>Open Family</Button>
          )}
        </div>
      </div>
    </Card>
  );
}
