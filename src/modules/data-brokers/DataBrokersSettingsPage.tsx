/**
 * Privacy settings page (sidebar, Privacy group): letters, the letter template and household
 * custom fields, Sightings and deleting the module's data.
 */
import { useEffect, useState } from "react";
import { useBookReadOnly } from "../../book-access";
import { PageHeader } from "../../components";
import type { ModulePageProps } from "../types";
import { useSectionScroll } from "../use-section-scroll";
import { loadOutlookSettings, outlookModuleKey } from "../../outlook";
import { loadSettings } from "../../settings";
import { CustomFieldsCard } from "./CustomFieldsCard";
import { MODULE_ID, type ModuleOutlookState } from "./DataBrokersOutlook";
import { LetterTemplateEditor } from "./LetterTemplateEditor";
import { ModuleControls } from "./ModuleControls";
import { DataBrokersSettingsCard, SightingsSettings } from "./SettingsCard";

const SECTION_IDS = [
  "data-brokers-settings-general",
  "data-brokers-settings-template",
  "data-brokers-settings-sightings",
] as const;

export function DataBrokersSettingsPage({
  repos,
  onOpenPage,
  onModuleChanged,
  params,
}: ModulePageProps) {
  useSectionScroll(params, SECTION_IDS);
  const readOnly = useBookReadOnly();
  const [fieldsVersion, setFieldsVersion] = useState(0);
  // Sightings and Delete all show only once the Data brokers card's own settings have loaded.
  const [loadedFor, setLoadedFor] = useState<typeof repos | null>(null);
  const cardLoaded = loadedFor === repos;
  useEffect(() => {
    let live = true;
    void repos.privacySettings
      .get()
      .then(() => {
        if (live) setLoadedFor(repos);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [repos]);
  // The Data brokers Outlook connection, for the template preview's "Send to me".
  const [outlook, setOutlook] = useState<ModuleOutlookState>({ clientId: null, connection: null });
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const bookPath = (await loadSettings()).bookPath;
        const saved = await loadOutlookSettings();
        const key = bookPath ? outlookModuleKey(bookPath, MODULE_ID) : null;
        const stored = key === null ? undefined : saved.connections[key];
        if (!live) return;
        setOutlook({
          clientId: saved.clientId,
          connection:
            stored && saved.clientId
              ? {
                  address: stored.address,
                  connectionId: stored.connectionId,
                  sendAs: stored.sendAs ?? null,
                }
              : null,
        });
      } catch {
        // A failed read means "not connected".
      }
    })();
    return () => {
      live = false;
    };
  }, []);
  return (
    <section className="page data-brokers-settings-page">
      <PageHeader
        title="Privacy settings"
        subtitle="Letters, templates, Sightings and your Privacy data"
      />
      <div className="settings-stack">
        <div id="data-brokers-settings-general">
          <DataBrokersSettingsCard
            repos={repos}
            onOpenPage={onOpenPage}
            onModuleChanged={onModuleChanged}
          />
        </div>
        <div id="data-brokers-settings-template">
          {cardLoaded && (
            <>
              <LetterTemplateEditor
                repos={repos}
                fieldsVersion={fieldsVersion}
                readOnly={readOnly}
                outlook={outlook}
              />
              <CustomFieldsCard
                repos={repos}
                memberId={null}
                title="Household custom fields"
                hint="Values every letter template can use as {key}. A person's own field on the Family page beats a household field with the same key."
                readOnly={readOnly}
                onChanged={() => setFieldsVersion((v) => v + 1)}
              />
            </>
          )}
        </div>
        <div id="data-brokers-settings-sightings">
          {cardLoaded && <SightingsSettings repos={repos} />}
        </div>
        {cardLoaded && <ModuleControls repos={repos} onModuleChanged={onModuleChanged} />}
      </div>
    </section>
  );
}
