/**
 * Settings → Appearance: theme and density radio groups. A change is applied to the page at once
 * (instant feedback), then persisted through `onUpdate({ ui })`; if persisting fails the control
 * and the applied preferences revert and an alert is shown.
 */
import { useState } from "react";
import { Card, InlineAlert } from "../../components";
import type { AppSettings } from "../../settings";
import {
  DEFAULT_UI_PREFERENCES,
  applyUiPreferences,
  type Density,
  type ThemePreference,
  type UiPreferences,
} from "../../ui-preferences";

interface RadioOption<T extends string> {
  value: T;
  label: string;
}

const THEME_OPTIONS: RadioOption<ThemePreference>[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

const DENSITY_OPTIONS: RadioOption<Density>[] = [
  { value: "comfortable", label: "Comfortable" },
  { value: "compact", label: "Compact" },
];

interface RadioGroupProps<T extends string> {
  legend: string;
  name: string;
  value: T;
  options: RadioOption<T>[];
  disabled?: boolean;
  onChange: (value: T) => void;
}

function RadioGroup<T extends string>({
  legend,
  name,
  value,
  options,
  disabled = false,
  onChange,
}: RadioGroupProps<T>) {
  return (
    <fieldset className="settings-radio-group">
      <legend>{legend}</legend>
      <div className="settings-radio-options">
        {options.map((option) => (
          <label key={option.value} className="settings-radio">
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={value === option.value}
              disabled={disabled}
              onChange={() => onChange(option.value)}
            />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

interface LocalChoice {
  /** The `settings.ui` object this choice was made against; a newer persisted value wins. */
  base: UiPreferences | undefined;
  value: UiPreferences;
}

interface AppearanceSectionProps {
  settings: AppSettings;
  onUpdate: (patch: Partial<AppSettings>) => Promise<void>;
  /** The open book is read-only: its theme and density are shown but cannot change. */
  readOnly?: boolean;
}

export function AppearanceSection({
  settings,
  onUpdate,
  readOnly = false,
}: AppearanceSectionProps) {
  const [local, setLocal] = useState<LocalChoice | null>(null);
  const [error, setError] = useState<string | null>(null);

  const persisted: UiPreferences = {
    theme: settings.ui?.theme ?? DEFAULT_UI_PREFERENCES.theme,
    density: settings.ui?.density ?? DEFAULT_UI_PREFERENCES.density,
  };
  const current = local !== null && local.base === settings.ui ? local.value : persisted;

  async function choose(patch: Partial<UiPreferences>) {
    const previous = current;
    const next: UiPreferences = { ...previous, ...patch };
    setError(null);
    setLocal({ base: settings.ui, value: next });
    applyUiPreferences(next);
    try {
      await onUpdate({ ui: next });
    } catch (e) {
      setLocal({ base: settings.ui, value: previous });
      applyUiPreferences(previous);
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <Card title="Appearance">
      <div className="settings-stack">
        <RadioGroup
          legend="Theme"
          name="settings-theme"
          value={current.theme}
          options={THEME_OPTIONS}
          disabled={readOnly}
          onChange={(theme) => void choose({ theme })}
        />
        <RadioGroup
          legend="Density"
          name="settings-density"
          value={current.density}
          options={DENSITY_OPTIONS}
          disabled={readOnly}
          onChange={(density) => void choose({ density })}
        />
        {readOnly && (
          <p className="settings-note">
            Appearance is saved in the book, so it can&apos;t change while the book is read-only.
          </p>
        )}
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      </div>
    </Card>
  );
}
