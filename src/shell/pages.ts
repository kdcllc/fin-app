/** Page registry for the sidebar and the pinned page tab. Register has no entry (D6): it opens as per-account tabs. */
import type { ComponentType } from "react";
import type { Repositories } from "../core";
import {
  BarChart3,
  BookOpen,
  Banknote,
  Briefcase,
  FileSpreadsheet,
  HandCoins,
  Receipt,
  FileText,
  Grid3x3,
  Landmark,
  LayoutDashboard,
  ListChecks,
  MessageSquare,
  Settings,
  Upload,
  Users,
} from "lucide-react";

export type PageId =
  | "dashboard"
  | "accounts"
  | "bills"
  | "payments"
  | "reports"
  | "ask"
  | "proposals"
  | "import"
  | "statements"
  | "entities"
  | "gnucash"
  | "invoices"
  | "customers"
  | "deposit-matching"
  | "receivables"
  | "settings";

export type PageGroup = "Overview" | "Books" | "Business" | "Insights" | "Data" | "Settings";

export interface PageDef {
  id: PageId;
  label: string;
  icon: ComponentType<{ size?: number; "aria-hidden"?: boolean }>;
  group: PageGroup;
}

export const PAGES: PageDef[] = [
  { id: "dashboard", label: "Dashboard", icon: LayoutDashboard, group: "Overview" },
  { id: "accounts", label: "Accounts", icon: Landmark, group: "Books" },
  { id: "bills", label: "Bills Grid", icon: Grid3x3, group: "Books" },
  { id: "payments", label: "Payments", icon: Banknote, group: "Books" },
  { id: "invoices", label: "Invoices", icon: Receipt, group: "Business" },
  { id: "customers", label: "Customers", icon: Briefcase, group: "Business" },
  { id: "deposit-matching", label: "Deposits & Matching", icon: HandCoins, group: "Business" },
  { id: "receivables", label: "Receivables", icon: FileSpreadsheet, group: "Business" },
  { id: "reports", label: "Reports", icon: BarChart3, group: "Insights" },
  { id: "ask", label: "Ask", icon: MessageSquare, group: "Insights" },
  { id: "proposals", label: "Proposals", icon: ListChecks, group: "Insights" },
  { id: "import", label: "Import", icon: Upload, group: "Data" },
  { id: "statements", label: "Statements", icon: FileText, group: "Data" },
  { id: "entities", label: "Manage Entities", icon: Users, group: "Data" },
  { id: "gnucash", label: "GnuCash", icon: BookOpen, group: "Data" },
  { id: "settings", label: "Settings", icon: Settings, group: "Settings" },
];

/** Sidebar groups in display order; Settings is rendered separately at the bottom. */
export const SIDEBAR_GROUPS: Exclude<PageGroup, "Settings">[] = [
  "Overview",
  "Books",
  "Business",
  "Insights",
  "Data",
];

export function pageDef(id: PageId): PageDef {
  return PAGES.find((p) => p.id === id) ?? PAGES[0];
}

/** Props shared by the Business pages (Invoices, Customers, Deposits & Matching, Receivables). */
export interface BusinessPageProps {
  repos: Repositories;
  onOpenPage: (id: PageId, opts?: { invoiceId?: number }) => void;
  focusInvoiceId?: number | null;
}
