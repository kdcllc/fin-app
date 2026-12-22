/** Investments module: Portfolio, Securities and prices, the Portfolio card and its setup. */
import { Coins, TrendingUp } from "lucide-react";
import type { AppModule } from "../types";
import { hasBrokerage } from "./data";
import { InvestmentsSettingsCard } from "./InvestmentsSettingsCard";
import { PortfolioCard } from "./PortfolioCard";
import { PortfolioPage } from "./PortfolioPage";
import { SecuritiesPage } from "./SecuritiesPage";

export const investmentsModule: AppModule = {
  id: "investments",
  navGroup: { label: "Investments", after: "Books" },
  pages: [
    { id: "investments-portfolio", label: "Portfolio", icon: TrendingUp, component: PortfolioPage },
    {
      id: "investments-securities",
      label: "Securities and prices",
      icon: Coins,
      component: SecuritiesPage,
    },
  ],
  isActive: hasBrokerage,
  dashboardCards: [{ id: "portfolio", component: PortfolioCard }],
  settingsSections: [
    { id: "settings-investments", label: "Investments", component: InvestmentsSettingsCard },
  ],
};
