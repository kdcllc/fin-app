/**
 * Business settings page (sidebar, Business group): the business profile, invoice numbering,
 * templates and late fees. Wraps the existing `BusinessSettingsSection`; all persistence goes
 * through `src/core`.
 */
import { PageHeader } from "../../components";
import type { BusinessPageProps } from "../../modules/business/page-props";
import { BusinessSettingsSection } from "../settings/BusinessSettingsSection";

export interface BusinessSettingsPageProps extends Pick<BusinessPageProps, "repos" | "onOpenPage"> {
  /** Called after a business is created, changed or archived. */
  onBusinessesChanged?: () => void;
}

export function BusinessSettingsPage({ repos, onBusinessesChanged }: BusinessSettingsPageProps) {
  return (
    <section className="page business-settings-page">
      <PageHeader
        title="Business settings"
        subtitle="Profile, invoice numbering, templates and late fees"
      />
      <BusinessSettingsSection repos={repos} onBusinessesChanged={onBusinessesChanged} />
    </section>
  );
}
