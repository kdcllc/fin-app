/** Business module: invoicing, estimates, customers, time log, deposits, receivables, reports. */
import {
  Briefcase,
  Clock,
  FileSignature,
  FileSpreadsheet,
  HandCoins,
  PieChart,
  Receipt,
  ReceiptText,
  Settings,
} from "lucide-react";
import type { AppModule } from "../types";
import { businessAssistant } from "./assistant";
import { AssignBusinessAction } from "./AssignBusinessAction";
import { ApplyToInvoicesAction } from "./ApplyToInvoicesAction";
import { BusinessSettingsCard } from "./BusinessSettingsCard";
import {
  BusinessReportsModulePage,
  BusinessSettingsModulePage,
  CustomersModulePage,
  DepositMatchingModulePage,
  EstimatesModulePage,
  InvoicesModulePage,
  ReceivablesModulePage,
  TimeLogModulePage,
} from "./pages";
import { CategoryBusinessSetting } from "../../pages/business/CategoryBusinessSetting";
import { businessCategoryTab } from "../../pages/business/categories";
import { loadCategoryBusinessLabels } from "../../pages/business/category-business-label";
import { ReceivablesCard } from "./ReceivablesCard";
import { ReceiptsPage } from "./receipts/ReceiptsPage";

export const businessModule: AppModule = {
  id: "business",
  navGroup: { label: "Business", after: "Books" },
  pages: [
    { id: "invoices", label: "Invoices", icon: Receipt, component: InvoicesModulePage },
    { id: "estimates", label: "Estimates", icon: FileSignature, component: EstimatesModulePage },
    { id: "customers", label: "Customers", icon: Briefcase, component: CustomersModulePage },
    { id: "time-log", label: "Time Log", icon: Clock, component: TimeLogModulePage },
    {
      id: "deposit-matching",
      label: "Deposits & Matching",
      icon: HandCoins,
      component: DepositMatchingModulePage,
    },
    {
      id: "receivables",
      label: "Receivables",
      icon: FileSpreadsheet,
      component: ReceivablesModulePage,
    },
    { id: "receipts", label: "Receipts", icon: ReceiptText, component: ReceiptsPage },
    {
      id: "business-reports",
      label: "Business Reports",
      icon: PieChart,
      component: BusinessReportsModulePage,
    },
    {
      id: "business-settings",
      label: "Business settings",
      icon: Settings,
      component: BusinessSettingsModulePage,
    },
  ],
  install: {
    name: "Business",
    description:
      "Invoicing, estimates, customers, time log, deposits, receivables and reports for your businesses.",
    hasData: async (repos) => {
      if (repos.businesses === undefined) return false;
      return (await repos.businesses.listBusinesses(true)).length > 0;
    },
  },
  dashboardCards: [{ id: "receivables", label: "Receivables", component: ReceivablesCard }],
  settingsSections: [
    { id: "settings-business", label: "Business", component: BusinessSettingsCard },
  ],
  registerActions: [
    { id: "apply-to-invoices", component: ApplyToInvoicesAction },
    { id: "assign-business", component: AssignBusinessAction },
  ],
  categorySettings: [
    {
      id: "business-use",
      label: "Business use",
      component: CategoryBusinessSetting,
      loadLabels: loadCategoryBusinessLabels,
      tab: businessCategoryTab,
    },
  ],
  assistant: businessAssistant,
};
