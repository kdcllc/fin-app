/** Tab strip over the tab model: pinned page tab plus closable register/reconcile tabs. */
import { useMemo, type ReactNode } from "react";
import {
  BookOpen,
  CheckCheck,
  CreditCard,
  Landmark,
  Receipt,
  Scale,
  TrendingUp,
} from "lucide-react";
import { Tabs, type TabItem } from "../components";
import type { LedgerAccount } from "../core";
import { pageDef } from "./page-registry";
import { TAB_ID_PREFIX, tabLabel, type Tab, type TabState } from "./tab-model";

const ACCOUNT_TYPE_ICONS = {
  ASSET: Landmark,
  LIABILITY: CreditCard,
  INCOME: TrendingUp,
  EXPENSE: Receipt,
  EQUITY: Scale,
} as const;

function tabIcon(tab: Tab, accounts: Map<number, LedgerAccount>): ReactNode {
  if (tab.kind === "page" || tab.kind === "pageTab") {
    const PageIcon = pageDef(tab.pageId ?? "dashboard").icon;
    return <PageIcon size={14} />;
  }
  if (tab.kind === "reconcile") return <CheckCheck size={14} />;
  const type = tab.accountId === undefined ? undefined : accounts.get(tab.accountId)?.type;
  const TypeIcon = type === undefined ? BookOpen : ACCOUNT_TYPE_ICONS[type];
  return <TypeIcon size={14} />;
}

export interface TabStripProps {
  state: TabState;
  accounts: Map<number, LedgerAccount>;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}

export function TabStrip({ state, accounts, onSelect, onClose }: TabStripProps) {
  const items = useMemo<TabItem[]>(
    () =>
      state.tabs.map((tab) => ({
        id: tab.id,
        label: tabLabel(tab, accounts),
        icon: tabIcon(tab, accounts),
        pinned: tab.kind === "page",
        closable: tab.kind !== "page",
      })),
    [state.tabs, accounts],
  );
  return (
    <Tabs
      aria-label="Open pages"
      idPrefix={TAB_ID_PREFIX}
      tabs={items}
      selectedId={state.activeId}
      onSelect={onSelect}
      onClose={onClose}
      className="shell-tabs"
    />
  );
}
