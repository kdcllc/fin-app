/** Settings section: residence state, letter wording and daily cap; links to Family. */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Button,
  Card,
  ConfirmDialog,
  Field,
  InlineAlert,
  Select,
  TextInput,
} from "../../components";
import {
  MAX_DAILY_CAP,
  MIN_DAILY_CAP,
  checkWording,
  type PrivacySettings,
  type Repositories,
} from "../../core";
import { tavilyClearKey, tavilyKeyStatus, tavilySetKey } from "../../data-brokers-ipc";
import type { ModuleSlotProps } from "../types";
import { ModuleControls } from "./ModuleControls";
import { US_STATES, errorText, searchErrorText } from "./labels";

export function DataBrokersSettingsCard({ repos, onOpenPage, onModuleChanged }: ModuleSlotProps) {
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
    <>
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
      <SightingsSettings repos={repos} />
      <ModuleControls repos={repos} onModuleChanged={onModuleChanged} />
    </>
  );
}

const NOTICE =
  "Turning this on sends the names (the full name and any other names), city and state of consenting adults in your family to Tavily, an outside search service, to find which data brokers list them. Nothing is sent for children or for people marked Skipped. Searches run only when you press Search now.";

/** The optional Tavily key and the sightings switch. The key is never read back or shown. */
function SightingsSettings({ repos }: { repos: Repositories }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [hasText, setHasText] = useState(false);
  const [stored, setStored] = useState<boolean | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmOn, setConfirmOn] = useState(false);

  const refresh = useCallback(async () => {
    const [status, sw] = await Promise.all([tavilyKeyStatus(), repos.privacySettings.sightings()]);
    setStored(status.stored);
    setEnabled(sw.enabled && sw.notice_at !== null);
  }, [repos]);

  useEffect(() => {
    void Promise.resolve()
      .then(refresh)
      .catch((e: unknown) => setError(searchErrorText(e)));
  }, [refresh]);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await work();
      await refresh();
    } catch (e) {
      setError(searchErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  const saveKey = () =>
    run(async () => {
      const input = inputRef.current;
      if (input === null || input.value === "") return;
      await tavilySetKey(input.value);
      input.value = "";
      setHasText(false);
    });

  const removeKey = () =>
    run(async () => {
      await tavilyClearKey();
      await repos.privacySettings.setSightings(false, null);
    });

  const turnOn = () => {
    setConfirmOn(false);
    return run(() => repos.privacySettings.setSightings(true, new Date().toISOString()));
  };

  return (
    <Card title="Sightings (optional)">
      <div className="settings-stack">
        <p>
          Sightings look for family members on data broker sites using Tavily, an outside search
          service. They need a Tavily API key and stay off until you turn them on.
        </p>
        <p>{stored === null ? "" : stored ? "A key is stored." : "No key is stored."}</p>
        <Field label="Tavily API key">
          <TextInput
            ref={inputRef}
            type="password"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            onChange={(e) => setHasText(e.target.value !== "")}
          />
        </Field>
        <div className="settings-actions">
          <Button disabled={busy || !hasText} onClick={() => void saveKey()}>
            Save key
          </Button>
          {stored === true && (
            <Button disabled={busy} onClick={() => void removeKey()}>
              Remove key
            </Button>
          )}
        </div>
        <p>{enabled ? "Sightings are on." : "Sightings are off."}</p>
        <div className="settings-actions">
          {enabled ? (
            <Button
              disabled={busy}
              onClick={() => void run(() => repos.privacySettings.setSightings(false, null))}
            >
              Turn off sightings
            </Button>
          ) : (
            <Button disabled={busy || stored !== true} onClick={() => setConfirmOn(true)}>
              Turn on sightings
            </Button>
          )}
        </div>
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      </div>
      <ConfirmDialog
        open={confirmOn}
        title="Turn on sightings"
        message={NOTICE}
        confirmLabel="Turn on"
        onConfirm={() => void turnOn()}
        onCancel={() => setConfirmOn(false)}
      />
    </Card>
  );
}
