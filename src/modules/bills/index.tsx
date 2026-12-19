/** Bills module: Insurance page, "Bills due" dashboard card and read-only bill and document tools. */
import { ShieldCheck } from "lucide-react";
import type { AppModule } from "../types";
import { billsAssistant } from "./assistant";
import { BillsDueCard } from "./BillsDueCard";
import { InsurancePage } from "./InsurancePage";

export const billsModule: AppModule = {
  id: "bills",
  navGroup: { label: "Bills & insurance", after: "Books" },
  pages: [{ id: "insurance", label: "Insurance", icon: ShieldCheck, component: InsurancePage }],
  isActive: async () => true,
  dashboardCards: [{ id: "bills-due", component: BillsDueCard }],
  assistant: billsAssistant,
};
