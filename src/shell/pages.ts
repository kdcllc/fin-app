/** Page registry for the sidebar and the pinned page tab. Register has no entry (D6): it opens as per-account tabs. */
import type { ComponentType } from "react";
import {
  BarChart3,
  Banknote,
  CircleHelp,
  Download,
  Grid3x3,
  Landmark,
  LayoutDashboard,
  ListChecks,
  MessageSquare,
  Search,
  Settings,
  Upload,
  Users,
} from "lucide-react";

export type CorePageId =
  | "dashboard"
  | "accounts"
  | "bills"
  | "payments"
  | "search"
  | "reports"
  | "ask"
  | "proposals"
  | "import"
  | "export"
  | "entities"
  | "help"
  | "settings";

/** Core ids plus the ids of installed module pages. */
export type PageId = string;

/** Group label; core groups plus module nav group labels. */
export type PageGroup = string;

export type CoreGroup = "Overview" | "Books" | "Insights" | "Data" | "Settings";

export interface PageDef {
  id: string;
  label: string;
  icon: ComponentType<{ size?: number; "aria-hidden"?: boolean }>;
  group: PageGroup;
}

export const PAGES: PageDef[] = [
  { id: "dashboard", label: "Dashboard", icon: LayoutDashboard, group: "Overview" },
  { id: "accounts", label: "Accounts", icon: Landmark, group: "Books" },
  { id: "bills", label: "Bills Grid", icon: Grid3x3, group: "Bills & insurance" },
  { id: "payments", label: "Payments", icon: Banknote, group: "Books" },
  { id: "search", label: "Search", icon: Search, group: "Books" },
  { id: "reports", label: "Reports", icon: BarChart3, group: "Insights" },
  { id: "ask", label: "Ask", icon: MessageSquare, group: "Insights" },
  { id: "proposals", label: "Proposals", icon: ListChecks, group: "Insights" },
  { id: "import", label: "Import", icon: Upload, group: "Data" },
  { id: "export", label: "Export", icon: Download, group: "Data" },
  { id: "entities", label: "Manage Entities", icon: Users, group: "Data" },
  { id: "help", label: "Help", icon: CircleHelp, group: "Settings" },
  { id: "settings", label: "Settings", icon: Settings, group: "Settings" },
];

/** Core sidebar groups in display order; module groups are placed after the group they name. Settings is rendered separately at the bottom. */
export const CORE_GROUPS: Exclude<CoreGroup, "Settings">[] = [
  "Overview",
  "Books",
  "Insights",
  "Data",
];

const CORE_PAGE_IDS: ReadonlySet<string> = new Set(PAGES.map((p) => p.id));

export function isCorePageId(id: string): id is CorePageId {
  return CORE_PAGE_IDS.has(id);
}

/** Page ids of the import pages that the one Import page replaced; they open Import. */
export const LEGACY_IMPORT_PAGE_IDS: ReadonlySet<string> = new Set([
  "statements",
  "gnucash",
  "quickbooks",
]);

/** The page an id opens today: the old import page ids open Import, every other id is unchanged. */
export function resolvePageId(id: string): string {
  return LEGACY_IMPORT_PAGE_IDS.has(id) ? "import" : id;
}
