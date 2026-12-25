/** Investments settings page (sidebar, Investments group): setup, live prices and retirement. */
import { PageHeader } from "../../components";
import type { ModulePageProps } from "../types";
import { useSectionScroll } from "../use-section-scroll";
import { InvestmentsSettingsCard } from "./InvestmentsSettingsCard";
import { RetirementSettingsCard } from "./RetirementSettingsCard";

const SECTION_IDS = ["investments-settings-general", "investments-settings-retirement"] as const;

export function InvestmentsSettingsPage({
  repos,
  onOpenPage,
  onModuleChanged,
  params,
}: ModulePageProps) {
  useSectionScroll(params, SECTION_IDS);
  return (
    <section className="page investments-settings-page">
      <PageHeader
        title="Investments settings"
        subtitle="Brokerage setup, live prices and retirement"
      />
      <div className="settings-stack">
        <div id="investments-settings-general">
          <InvestmentsSettingsCard
            repos={repos}
            onOpenPage={onOpenPage}
            onModuleChanged={onModuleChanged}
          />
        </div>
        <div id="investments-settings-retirement">
          <RetirementSettingsCard repos={repos} onModuleChanged={onModuleChanged} />
        </div>
      </div>
    </section>
  );
}
