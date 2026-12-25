/** Privacy settings page (sidebar, Privacy group): letters, Sightings and deleting the module's data. */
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
          <SightingsSettings repos={repos} />
        </div>
        <ModuleControls repos={repos} onModuleChanged={onModuleChanged} />
      </div>
    </section>
  );
}
