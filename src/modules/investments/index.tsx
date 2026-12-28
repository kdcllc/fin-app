/** Investments module: Portfolio, Securities and prices, the Portfolio card and its setup. */
import { ChartColumn, Coins, Gem, PiggyBank, Settings, TrendingUp } from "lucide-react";
import type { AppModule } from "../types";
import { deleteInvestmentTransaction } from "../../core";
import { investmentsExporter } from "./export";
import { hasInvestmentsData, isInvestmentTransaction } from "./data";
import { investmentsImporter } from "./importer";
import { InvestmentEditDialog } from "./InvestmentEditDialog";
import { InvestmentReportsPage } from "./InvestmentReportsPage";
import { InvestmentsSettingsPage } from "./InvestmentsSettingsPage";
import { MarketPricesCard } from "./MarketPricesCard";
import { MetalsPage } from "./MetalsPage";
import { PortfolioCard } from "./PortfolioCard";
import { PortfolioPage } from "./PortfolioPage";
import { RetirementPage } from "./RetirementPage";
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
    {
      id: "investments-reports",
      label: "Investment reports",
      icon: ChartColumn,
      component: InvestmentReportsPage,
    },
    {
      id: "investments-settings",
      label: "Investments settings",
      icon: Settings,
      component: InvestmentsSettingsPage,
    },
  ],
  install: {
    name: "Investments",
    description:
      "Brokerage and retirement accounts, holdings, metals and live prices, with a portfolio view.",
    hasData: hasInvestmentsData,
    settingsPageId: "investments-settings",
  },
  dashboardCards: [
    { id: "portfolio", label: "Portfolio", component: PortfolioCard },
    { id: "market-prices", label: "Market prices", component: MarketPricesCard },
  ],
  exporter: investmentsExporter,
  importer: investmentsImporter,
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
