/** Investments module: Portfolio, Securities and prices, the Portfolio card and its setup. */
import { Coins, Gem, PiggyBank, TrendingUp } from "lucide-react";
import type { AppModule } from "../types";
import { deleteInvestmentTransaction } from "../../core";
import { hasInvestmentsData, isInvestmentTransaction } from "./data";
import { InvestmentEditDialog } from "./InvestmentEditDialog";
import { InvestmentsSettingsCard } from "./InvestmentsSettingsCard";
import { MarketPricesCard } from "./MarketPricesCard";
import { MetalsPage } from "./MetalsPage";
import { PortfolioCard } from "./PortfolioCard";
import { PortfolioPage } from "./PortfolioPage";
import { RetirementPage } from "./RetirementPage";
import { RetirementSettingsCard } from "./RetirementSettingsCard";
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
    {
      id: "investments-retirement",
      label: "Retirement",
      icon: PiggyBank,
      component: RetirementPage,
    },
    { id: "investments-metals", label: "Metals", icon: Gem, component: MetalsPage },
  ],
  install: {
    name: "Investments",
    description:
      "Brokerage and retirement accounts, holdings, metals and live prices, with a portfolio view.",
    hasData: hasInvestmentsData,
  },
  dashboardCards: [
    { id: "portfolio", label: "Portfolio", component: PortfolioCard },
    { id: "market-prices", label: "Market prices", component: MarketPricesCard },
  ],
  settingsSections: [
    { id: "settings-investments", label: "Investments", component: InvestmentsSettingsCard },
    { id: "settings-retirement", label: "Retirement", component: RetirementSettingsCard },
  ],
  transactionEditors: [
    {
      id: "investments",
      handles: isInvestmentTransaction,
      Editor: InvestmentEditDialog,
      remove: async (repos, transactionId, { expected }) => {
        await deleteInvestmentTransaction(repos, transactionId, { expected });
      },
      holdingNotice: "Record holding transactions on the Portfolio page",
      handlesHolding: true,
    },
  ],
};
