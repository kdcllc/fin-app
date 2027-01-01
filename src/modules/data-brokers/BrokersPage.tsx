/** Brokers page: the catalog, each broker on or off, and the include-all switch. */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Button,
  Card,
  Checkbox,
  Field,
  InlineAlert,
  PageHeader,
  TextInput,
} from "../../components";
import {
  applyCatalogRefreshDetailed,
  brokersOff,
  defaultOffIds,
  refreshCatalog,
  type CatalogRefreshPlan,
  type CatalogRefreshRecord,
  type DataBroker,
  type PrivacySettings,
} from "../../core";
import { fetchCatalog } from "./ipc";
import type { ModulePageProps } from "../types";
import { CatalogRefreshDialog } from "./CatalogRefreshDialog";
import {
  dateText,
  errorText,
  outcomeReasonText,
  refreshErrorText,
  reloadCatalog,
  useActiveCatalog,
} from "./labels";

const TIER_LABELS = {
  people_search: "People search",
  largest: "Largest",
  other: "Other",
} as const;

/** The ids that are off for these settings. */
function offIds(
  catalog: readonly DataBroker[],
  gone: ReadonlySet<string>,
  s: PrivacySettings,
): Set<string> {
  const optIns = s.include_default_off ? [...defaultOffIds(catalog)] : s.enabled_brokers;
  const off = brokersOff(catalog, s.disabled_brokers, optIns);
  for (const id of gone) off.add(id);
  return off;
}

export function BrokersPage({ repos }: ModulePageProps) {
  const { catalog, unregistered, loadError } = useActiveCatalog(repos);
  const [last, setLast] = useState<CatalogRefreshRecord | null>(null);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [plan, setPlan] = useState<CatalogRefreshPlan | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [settings, setSettings] = useState<PrivacySettings | null>(null);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void repos.privacySettings
      .get()
      .then(setSettings)
      .catch((e: unknown) => setError(errorText(e)));
  }, [repos]);

  useEffect(() => {
    void repos.privacyCatalog
      .lastRefresh()
      .then(setLast)
      .catch(() => setLast(null));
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

  const off = useMemo(
    () => (settings === null ? new Set<string>() : offIds(catalog, unregistered, settings)),
    [settings, catalog, unregistered],
  );

  async function check() {
    setError(null);
    setNotice(null);
    setChecking(true);
    let fetchFailed = false;
    let fetched = false;
    try {
      const next = await refreshCatalog(
        repos,
        async () => {
          try {
            const body = await fetchCatalog();
            fetched = true;
            return body;
          } catch (e) {
            fetchFailed = true;
            throw e;
          }
        },
        new Date(),
      );
      setPlan(next);
    } catch (e) {
      setError(refreshErrorText(e, fetchFailed, fetched));
      // The book's list could not be read: tell every page, so the same notice shows everywhere.
      if (!fetchFailed && !fetched) await reloadCatalog(repos);
    } finally {
      setChecking(false);
    }
  }

  async function apply(ids: ReadonlySet<string>) {
    if (plan === null) return;
    setApplying(true);
    setError(null);
    try {
      const { record, skipped } = await applyCatalogRefreshDetailed(repos, plan, ids, new Date());
      await reloadCatalog(repos);
      setLast(record);
      setPlan(null);
      const left =
        skipped.length === 0
          ? ""
          : ` Skipped ${skipped.length}: ${skipped
              .slice(0, 5)
              .map((x) => `${x.name} (${outcomeReasonText(x.reason)})`)
              .join("; ")}${skipped.length > 5 ? "; …" : ""}.`;
      setNotice(
        `Catalog updated: ${record.added} added, ${record.reactivated} registered again, ${record.removed} no longer registered, ${record.changed} changed.${left}`,
      );
    } catch (e) {
      setError(errorText(e));
    } finally {
      setApplying(false);
    }
  }

  const shown = catalog.filter((b) =>
    `${b.name} ${b.domain}`.toLowerCase().includes(query.trim().toLowerCase()),
  );

  const toggle = (id: string, on: boolean) => {
    if (settings === null || unregistered.has(id)) return;
    const disabled = settings.disabled_brokers.filter((x) => x !== id);
    const enabled = settings.enabled_brokers.filter((x) => x !== id);
    const isDefaultOff = defaultOffIds(catalog).has(id);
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
            : `${catalog.length - off.size} of ${catalog.length} brokers are on.`
        }
      />
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {loadError !== null && <InlineAlert tone="error">{loadError}</InlineAlert>}
      {notice !== null && <InlineAlert tone="success">{notice}</InlineAlert>}
      <div className="data-brokers-catalog">
        <p className="data-brokers-catalog-line">
          {last === null
            ? "Catalog from the app (never refreshed)"
            : `Catalog updated ${dateText(last.applied_at)}`}
        </p>
        <Button variant="secondary" disabled={checking || applying} onClick={() => void check()}>
          Refresh catalog
        </Button>
        {checking && <span role="status"> Checking the registries…</span>}
      </div>
      {plan !== null && (
        <CatalogRefreshDialog
          plan={plan}
          busy={applying}
          onApply={(ids) => void apply(ids)}
          onClose={() => {
            // Escape or Close must not drop the review while the changes are being applied.
            if (!applying) setPlan(null);
          }}
        />
      )}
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
                  {unregistered.has(b.id) && (
                    <span className="data-brokers-tag">No longer registered</span>
                  )}
                  <div>
                    {TIER_LABELS[b.tier]} · {b.privacy_email ?? "no mailbox"}
                  </div>
                </div>
                <Checkbox
                  label={`${b.name} on`}
                  checked={!off.has(b.id)}
                  disabled={unregistered.has(b.id)}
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
