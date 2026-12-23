/** Data brokers module: Family, Brokers and Letters pages and their settings section. */
import { Mail, ShieldCheck, Users } from "lucide-react";
import type { AppModule } from "../types";
import { BrokersPage } from "./BrokersPage";
import { FamilyPage } from "./FamilyPage";
import { LettersPage } from "./LettersPage";
import { DataBrokersSettingsCard } from "./SettingsCard";

export const dataBrokersModule: AppModule = {
  id: "data-brokers",
  navGroup: { label: "Privacy", after: "Insights" },
  pages: [
    { id: "data-brokers-family", label: "Family", icon: Users, component: FamilyPage },
    { id: "data-brokers-brokers", label: "Brokers", icon: ShieldCheck, component: BrokersPage },
    { id: "data-brokers-letters", label: "Letters", icon: Mail, component: LettersPage },
  ],
  isActive: async (repos) => (await repos.privacyMembers.list()).length > 0,
  settingsSections: [
    { id: "settings-data-brokers", label: "Data brokers", component: DataBrokersSettingsCard },
  ],
};
