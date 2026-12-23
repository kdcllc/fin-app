/** Brokers page: the catalog, each broker on or off, and the include-all switch. */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Card, Checkbox, Field, InlineAlert, PageHeader, TextInput } from "../../components";
import { BROKER_CATALOG, brokersOff, defaultOffIds, type PrivacySettings } from "../../core";
import type { ModulePageProps } from "../types";
import { errorText } from "./labels";

const TIER_LABELS = {
  people_search: "People search",
  largest: "Largest",
  other: "Other",
} as const;

/** The ids that are off for these settings. */
function offIds(s: PrivacySettings): Set<string> {
  const optIns = s.include_default_off ? [...defaultOffIds(BROKER_CATALOG)] : s.enabled_brokers;
  return brokersOff(BROKER_CATALOG, s.disabled_brokers, optIns);
}

export function BrokersPage({ repos }: ModulePageProps) {
  const [settings, setSettings] = useState<PrivacySettings | null>(null);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void repos.privacySettings
      .get()
      .then(setSettings)
      .catch((e: unknown) => setError(errorText(e)));
  }, [repos]);

  const save = useCallback(
    async (next: PrivacySettings) => {
      setError(null);
      try {
        setSettings(await repos.privacySettings.save(next));
      } catch (e) {
        setError(errorText(e));
      }
    },
    [repos],
  );

  const off = useMemo(() => (settings === null ? new Set<string>() : offIds(settings)), [settings]);
  const shown = BROKER_CATALOG.filter((b) =>
    `${b.name} ${b.domain}`.toLowerCase().includes(query.trim().toLowerCase()),
  );

  const toggle = (id: string, on: boolean) => {
    if (settings === null) return;
    const disabled = settings.disabled_brokers.filter((x) => x !== id);
    const enabled = settings.enabled_brokers.filter((x) => x !== id);
    const isDefaultOff = defaultOffIds(BROKER_CATALOG).has(id);
    if (on) {
      if (isDefaultOff) enabled.push(id);
    } else {
      disabled.push(id);
    }
    void save({ ...settings, disabled_brokers: disabled, enabled_brokers: enabled });
  };

  return (
    <section className="page data-brokers-page">
      <PageHeader
        title="Brokers"
        subtitle={
          settings === null
            ? undefined
            : `${BROKER_CATALOG.length - off.size} of ${BROKER_CATALOG.length} brokers are on.`
        }
      />
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {settings !== null && (
        <Card title="Which brokers">
          <Checkbox
            label="Include every registered broker"
            checked={settings.include_default_off}
            onChange={(e) => void save({ ...settings, include_default_off: e.target.checked })}
          />
          <Field label="Search brokers">
            <TextInput value={query} onChange={(e) => setQuery(e.target.value)} />
          </Field>
          <ul className="data-brokers-list">
            {shown.map((b) => (
              <li key={b.id} className="data-brokers-row">
                <div>
                  <strong>{b.name}</strong>
                  <div>
                    {TIER_LABELS[b.tier]} · {b.privacy_email ?? "no mailbox"}
                  </div>
                </div>
                <Checkbox
                  label={`${b.name} on`}
                  checked={!off.has(b.id)}
                  onChange={(e) => toggle(b.id, e.target.checked)}
                />
              </li>
            ))}
          </ul>
        </Card>
      )}
    </section>
  );
}
