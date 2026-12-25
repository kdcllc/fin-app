/** Data brokers module: Family, Brokers, Letters, Replies and Sightings pages and their settings section. */
import { Inbox, Mail, Radar, ShieldCheck, Users } from "lucide-react";
import type { AppModule } from "../types";
import { BrokersPage } from "./BrokersPage";
import { FamilyPage } from "./FamilyPage";
import { LettersPage } from "./LettersPage";
import { RepliesPage } from "./RepliesPage";
import { SightingsPage } from "./SightingsPage";
import { DataBrokersSettingsCard } from "./SettingsCard";

export const dataBrokersModule: AppModule = {
  id: "data-brokers",
  navGroup: { label: "Privacy", after: "Insights" },
  pages: [
    { id: "data-brokers-family", label: "Family", icon: Users, component: FamilyPage },
    { id: "data-brokers-brokers", label: "Brokers", icon: ShieldCheck, component: BrokersPage },
    { id: "data-brokers-letters", label: "Letters", icon: Mail, component: LettersPage },
    { id: "data-brokers-replies", label: "Replies", icon: Inbox, component: RepliesPage },
    { id: "data-brokers-sightings", label: "Sightings", icon: Radar, component: SightingsPage },
  ],
  install: {
    name: "Privacy (data brokers)",
    description:
      "Ask data brokers to remove your household's records: family, brokers, letters, replies and sightings.",
    hasData: async (repos) =>
      (await repos.privacyMembers.list()).length > 0 ||
      (await repos.privacyLetters.list()).length > 0,
  },
  settingsSections: [
    { id: "settings-data-brokers", label: "Data brokers", component: DataBrokersSettingsCard },
  ],
};
