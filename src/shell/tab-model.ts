/** Pure tab reducer for the app shell. Session-only state; no persistence. */
import type { LedgerAccount } from "../core";
import type { PageId } from "./pages";
import { pageDef } from "./page-registry";

export interface Tab {
  id: string;
  kind: "page" | "register" | "reconcile";
  pageId?: PageId;
  accountId?: number;
}

export interface TabState {
  tabs: Tab[];
  activeId: string;
}

export type TabAction =
  | { type: "selectPage"; pageId: PageId }
  | { type: "openRegister"; accountId: number }
  | { type: "openReconcile"; accountId: number }
  | { type: "close"; id: string }
  | { type: "closeActive" }
  | { type: "select"; id: string }
  | { type: "cycle"; delta: 1 | -1 };

export const PINNED_TAB_ID = "page";

export const registerTabId = (accountId: number) => `register:${accountId}`;
export const reconcileTabId = (accountId: number) => `reconcile:${accountId}`;

export function initialTabState(pageId: PageId = "dashboard"): TabState {
  return { tabs: [{ id: PINNED_TAB_ID, kind: "page", pageId }], activeId: PINNED_TAB_ID };
}

function openAccountTab(state: TabState, tab: Tab): TabState {
  if (state.tabs.some((t) => t.id === tab.id)) {
    return { ...state, activeId: tab.id };
  }
  return { tabs: [...state.tabs, tab], activeId: tab.id };
}

function closeTab(state: TabState, id: string): TabState {
  const index = state.tabs.findIndex((t) => t.id === id);
  if (index <= 0) return state; // unknown id, or the pinned tab (always index 0)
  const tabs = state.tabs.filter((t) => t.id !== id);
  const activeId = state.activeId === id ? tabs[index - 1].id : state.activeId;
  return { tabs, activeId };
}

export function tabReducer(state: TabState, action: TabAction): TabState {
  switch (action.type) {
    case "selectPage":
      return {
        tabs: state.tabs.map((t) => (t.id === PINNED_TAB_ID ? { ...t, pageId: action.pageId } : t)),
        activeId: PINNED_TAB_ID,
      };
    case "openRegister":
      return openAccountTab(state, {
        id: registerTabId(action.accountId),
        kind: "register",
        accountId: action.accountId,
      });
    case "openReconcile":
      return openAccountTab(state, {
        id: reconcileTabId(action.accountId),
        kind: "reconcile",
        accountId: action.accountId,
      });
    case "close":
      return closeTab(state, action.id);
    case "closeActive":
      return closeTab(state, state.activeId);
    case "select":
      return state.tabs.some((t) => t.id === action.id) ? { ...state, activeId: action.id } : state;
    case "cycle": {
      const index = state.tabs.findIndex((t) => t.id === state.activeId);
      const next = (index + action.delta + state.tabs.length) % state.tabs.length;
      return { ...state, activeId: state.tabs[next].id };
    }
  }
}

export const TAB_ID_PREFIX = "shell";

export function accountLabel(accounts: Map<number, LedgerAccount>, accountId: number): string {
  return accounts.get(accountId)?.name ?? `Account ${accountId}`;
}

export function tabLabel(tab: Tab, accounts: Map<number, LedgerAccount>): string {
  if (tab.kind === "page") return pageDef(tab.pageId ?? "dashboard").label;
  const name = accountLabel(accounts, tab.accountId ?? 0);
  return tab.kind === "reconcile" ? `Reconcile · ${name}` : name;
}
