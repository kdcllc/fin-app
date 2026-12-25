/** Privacy settings page (sidebar, Privacy group): letters, Sightings and deleting the module's data. */
import { useEffect, useState } from "react";
import { PageHeader } from "../../components";
import type { ModulePageProps } from "../types";
import { useSectionScroll } from "../use-section-scroll";
import { ModuleControls } from "./ModuleControls";
import { DataBrokersSettingsCard, SightingsSettings } from "./SettingsCard";

const SECTION_IDS = ["data-brokers-settings-general", "data-brokers-settings-sightings"] as const;

export function DataBrokersSettingsPage({
  repos,
  onOpenPage,
  onModuleChanged,
  params,
}: ModulePageProps) {
  useSectionScroll(params, SECTION_IDS);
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
  return (
    <section className="page data-brokers-settings-page">
      <PageHeader title="Privacy settings" subtitle="Letters, Sightings and your Privacy data" />
      <div className="settings-stack">
        <div id="data-brokers-settings-general">
          <DataBrokersSettingsCard
            repos={repos}
            onOpenPage={onOpenPage}
            onModuleChanged={onModuleChanged}
          />
        </div>
        <div id="data-brokers-settings-sightings">
          {cardLoaded && <SightingsSettings repos={repos} />}
        </div>
        {cardLoaded && <ModuleControls repos={repos} onModuleChanged={onModuleChanged} />}
      </div>
    </section>
  );
}
