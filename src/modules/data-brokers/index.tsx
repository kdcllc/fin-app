/** Data brokers module: Family, Brokers, Letters, Replies and Sightings pages and the Privacy settings page. */
import { Inbox, Mail, Radar, Settings, ShieldCheck, Users } from "lucide-react";
import type { AppModule } from "../types";
import { BrokersPage } from "./BrokersPage";
import { FamilyPage } from "./FamilyPage";
import { LettersPage } from "./LettersPage";
import { RepliesPage } from "./RepliesPage";
import { SightingsPage } from "./SightingsPage";
import { DataBrokersSettingsPage } from "./DataBrokersSettingsPage";

export const dataBrokersModule: AppModule = {
  id: "data-brokers",
  navGroup: { label: "Privacy", after: "Insights" },
  pages: [
    { id: "data-brokers-family", label: "Family", icon: Users, component: FamilyPage },
    { id: "data-brokers-brokers", label: "Brokers", icon: ShieldCheck, component: BrokersPage },
    { id: "data-brokers-letters", label: "Letters", icon: Mail, component: LettersPage },
    { id: "data-brokers-replies", label: "Replies", icon: Inbox, component: RepliesPage },
    { id: "data-brokers-sightings", label: "Sightings", icon: Radar, component: SightingsPage },
    {
      id: "data-brokers-settings",
      label: "Privacy settings",
      icon: Settings,
      component: DataBrokersSettingsPage,
    },
  ],
  install: {
    name: "Privacy (data brokers)",
    settingsPageId: "data-brokers-settings",
    description:
      "Ask data brokers to remove your household's records: family, brokers, letters, replies and sightings.",
    hasData: async (repos) =>
      (await repos.privacyMembers.list()).length > 0 ||
      (await repos.privacyLetters.list()).length > 0,
  },
};
