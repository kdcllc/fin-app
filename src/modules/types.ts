/** Frozen module contract. Types only: no runtime imports, and nothing Business-specific. */
import type { ComponentType } from "react";
import type { AgentTool, Repositories } from "../core";
import type { PageDef } from "../shell/pages";

/** Free-form params handed to a page when it is opened. */
export type PageParams = Readonly<Record<string, unknown>>;

/** Opens a page by id, optionally with params. */
export type OpenPage = (pageId: string, params?: PageParams) => void;

export interface ModulePageProps {
  repos: Repositories;
  onOpenPage: OpenPage;
  /** Null when the page was opened without params. */
  params: PageParams | null;
  /** Asks the shell to re-check which modules are active. */
  onModuleChanged: () => void;
}

export interface ModulePage {
  /** Unique across core and module pages. */
  id: string;
  label: string;
  icon: PageDef["icon"];
  component: ComponentType<ModulePageProps>;
}

/** Props for dashboard cards and settings sections. */
export interface ModuleSlotProps {
  repos: Repositories | undefined;
  onOpenPage?: OpenPage;
}

export interface ModuleSettingsSection {
  /** DOM id of the section and id of its Settings tab; unique across modules. */
  id: string;
  label: string;
  component: ComponentType<ModuleSlotProps>;
}

export interface ModuleCard {
  id: string;
  component: ComponentType<ModuleSlotProps>;
}

export interface RegisterActionProps {
  repos: Repositories;
  /** Null when no row is selected. */
  transactionId: number | null;
  /** Changes whenever the register reloads. */
  refreshKey: number;
  /** Clears the page messages. */
  onStart: () => void;
  /**
   * Dialog rule: call with true when the action opens a dialog, and with false when it closes
   * and when the action unmounts with a dialog still open.
   */
  onDialogOpenChange: (open: boolean) => void;
  onDone: (message: string) => void;
}

export interface ModuleRegisterAction {
  id: string;
  component: ComponentType<RegisterActionProps>;
}

export interface CategorySettingProps {
  repos: Repositories;
  /** The expense category the setting is for. */
  accountId: number;
  /** Called after the setting was saved. */
  onChanged?: () => void;
}

/** A per-category setting a module adds to pages that show categories. */
export interface ModuleCategorySetting {
  /** Unique across modules. */
  id: string;
  label: string;
  component: ComponentType<CategorySettingProps>;
  /** Short text of the current setting for every category the module covers, by account id. */
  loadLabels(repos: Repositories): Promise<ReadonlyMap<number, string>>;
}

export interface ModuleActionCall {
  id: number | null;
  name: string;
  ok: boolean;
  resultJson: string;
  actionStatus: "pending" | "confirmed" | "cancelled" | "failed" | null;
  actionResultJson: string | null;
}

export interface ModuleActionCardProps {
  repos: Repositories;
  call: ModuleActionCall;
  /** True while the turn that produced the card is still running. */
  streaming: boolean;
  today: string;
  onOpenPage?: OpenPage;
  onChange: (
    id: number,
    status: "pending" | "confirmed" | "cancelled" | "failed",
    resultJson: string | null,
  ) => void;
  /** Reloads the persisted state (a claim lost to an earlier decision). */
  onReload: () => Promise<void>;
}

export interface ModuleAssistant {
  /**
   * Prefix of this assistant's action tools; non-empty and prefix-free against all others.
   * A successful call is stored as pending and shows the action card; a failed one shows an
   * error alert. Give read-only tools another name.
   */
  toolPrefix: string;
  /** System prompt text, added while a tool whose name starts with `toolPrefix` is offered. */
  prompt: string;
  /** Empty-state text shown when available. */
  exampleHint: string;
  createTools(): AgentTool[];
  isAvailable(repos: Repositories): Promise<boolean>;
  /** True when a tool result is a prepared action needing confirmation. */
  isAction(resultJson: string): boolean;
  /** History line for a call; null when the result is not an action. */
  historyLine(call: ModuleActionCall): string | null;
  /**
   * Confirm card. Claim the call with `repos.chat.setToolCallAction` before doing the work,
   * then store the outcome with `finalizeToolCallAction`.
   */
  ActionCard: ComponentType<ModuleActionCardProps>;
}

export interface AppModule {
  /** Unique module id. */
  id: string;
  /** Sidebar group the module's pages appear in, placed after the named core group. */
  navGroup: { label: string; after: "Overview" | "Books" | "Insights" | "Data" };
  /** Pages the module adds; ids unique across core and modules. */
  pages: readonly ModulePage[];
  /** Whether the module is currently active for the open book. */
  isActive(repos: Repositories): Promise<boolean>;
  /** Dashboard cards; none when absent. */
  dashboardCards?: readonly ModuleCard[];
  /** Settings sections; none when absent. */
  settingsSections?: readonly ModuleSettingsSection[];
  /** Register toolbar actions; none when absent. */
  registerActions?: readonly ModuleRegisterAction[];
  /** Per-category settings; none when absent. */
  categorySettings?: readonly ModuleCategorySetting[];
  /** Chat assistant; none when absent. */
  assistant?: ModuleAssistant;
}
