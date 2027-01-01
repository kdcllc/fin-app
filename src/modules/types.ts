/** Frozen module contract. Types only: no runtime imports, and nothing Business-specific. */
import type { ComponentType } from "react";
import type {
  AgentTool,
  ExportAccountSkip,
  ExportRequest,
  IifExtraBlocks,
  ImportFileSniff,
  ImportStage,
  Repositories,
  Transaction,
} from "../core";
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
  /** Asks the shell to re-check which modules are installed. */
  onModuleChanged: () => void;
  /**
   * Set when the page is shown in its own closable tab (opened with `params.openInTab`); closes
   * that tab. A page opened with `openInTab: { key, label }` gets a tab per key.
   */
  onCloseTab?: () => void;
}

export interface ModulePage {
  /** Unique across core and module pages. */
  id: string;
  label: string;
  icon: PageDef["icon"];
  component: ComponentType<ModulePageProps>;
}

/** Props for dashboard cards and settings cards (the sections of a module settings page). */
export interface ModuleSlotProps {
  repos: Repositories | undefined;
  onOpenPage?: OpenPage;
  /** Asks the shell to re-check which modules are installed (settings cards that switch a module). */
  onModuleChanged?: () => void;
}

export interface ModuleCard {
  id: string;
  /** Name shown when arranging the Dashboard; default: the id in words. */
  label?: string;
  /** Hidden on the Dashboard until the user adds it. */
  defaultHidden?: boolean;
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

/** A heading the Categories tab of Manage Entities groups categories under. */
export interface CategoryGroupInfo {
  key: string;
  label: string;
  /** Groups show in ascending order. */
  rank: number;
  /** Categories can be added to the group from a starter list. */
  canAdd: boolean;
}

/** Where one category belongs and what to show under its name. */
export interface CategoryRowInfo {
  groupKey: string;
  /** The parent chain, for a subcategory; null for a top-level one. */
  parentPath: string | null;
  /** Short text of its tax line, or that it has none. */
  line: string;
}

export interface CategoryGrouping {
  /** The group of categories not sorted yet; system categories such as Uncategorized sit there. */
  unsortedGroupKey: string;
  groups: CategoryGroupInfo[];
  rows: ReadonlyMap<number, CategoryRowInfo>;
}

/** The module-owned fields of the category form; the page treats both as opaque text. */
export interface CategoryFormValue {
  purpose: string;
  taxLine: string;
}

export interface CategoryFormFieldsProps {
  repos: Repositories;
  /** Null while creating. */
  accountId: number | null;
  /** The parent chosen in the form; null = top level. */
  parentId: number | null;
  value: CategoryFormValue;
  onChange: (value: CategoryFormValue) => void;
  /** Opens a page of the app, when the host can; used to link to settings. */
  onOpenPage?: OpenPage;
  disabled?: boolean;
}

export interface CategoryBulkActionProps {
  repos: Repositories;
  accountIds: number[];
  /** Called after the module changed the categories (or undid it): reload the list. */
  onChanged: () => void;
  /** Names a reason the action is off, such as a read-only book. */
  disabledReason?: string;
}

export interface CategoryAddActionProps {
  repos: Repositories;
  /** The group the action sits in; null beside New category (the module asks which). */
  groupKey: string | null;
  /** Where it sits: the list header (a toolbar button) or inside a group (a small button). */
  placement: "toolbar" | "group";
  /** Opens a page of the app, when the host can; used to link to settings. */
  onOpenPage?: OpenPage;
  /** Called after saving, with a sentence for the page and the created category ids. */
  onChanged: (message: string, createdIds: number[]) => void;
  /** Names a reason the action is off, such as a read-only book. */
  disabledReason?: string;
}

/** What a module adds to the Categories tab of Manage Entities: groups, form fields, actions. */
export interface ModuleCategoryTab {
  load(repos: Repositories): Promise<CategoryGrouping>;
  /** Form values of a category being edited, or the blank ones when `accountId` is null. */
  loadForm(repos: Repositories, accountId: number | null): Promise<CategoryFormValue>;
  /** Creates or updates the category, with its name, parent and module fields; returns its id. */
  saveForm(
    repos: Repositories,
    accountId: number | null,
    place: { name: string; parentId: number | null },
    value: CategoryFormValue,
  ): Promise<{ accountId: number }>;
  FormFields: ComponentType<CategoryFormFieldsProps>;
  /** Button for the ticked categories that are not yet sorted. */
  BulkAction: ComponentType<CategoryBulkActionProps>;
  /** Button that creates the starter categories of a group. */
  AddAction: ComponentType<CategoryAddActionProps>;
}

/** A per-category setting a module adds to pages that show categories. */
export interface ModuleCategorySetting {
  /** Unique across modules. */
  id: string;
  label: string;
  component: ComponentType<CategorySettingProps>;
  /** Short text of the current setting for every category the module covers, by account id. */
  loadLabels(repos: Repositories): Promise<ReadonlyMap<number, string>>;
  /** Groups and actions for the Categories tab of Manage Entities; the tab is a plain list without. */
  tab?: ModuleCategoryTab;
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

export interface TransactionEditorProps {
  repos: Repositories;
  transactionId: number;
  onClose: () => void;
  /** Called after saving; a message, when given, is shown as the page status. */
  onSaved: (message?: string) => void;
}

/**
 * Edits and deletes the transactions a module owns, in place of the generic dialog and delete
 * (which core refuses for those transactions). The register asks the installed modules' editors.
 */
export interface ModuleTransactionEditor {
  id: string;
  /** True when the module owns this transaction. Synchronous. */
  handles(tx: Pick<Transaction, "splits">): boolean;
  Editor: ComponentType<TransactionEditorProps>;
  remove(
    repos: Repositories,
    transactionId: number,
    opts: { expected?: Transaction },
  ): Promise<void>;
  /** Hint on the disabled Add transaction button of a holding account. */
  holdingNotice?: string;
  /** True when `remove` also deletes a transaction of a holding account the page has not loaded. */
  handlesHolding?: boolean;
}

/** What the Modules screen shows for an installable module, and how an unset choice is derived. */
export interface ModuleInstall {
  /** Name shown on the Modules screen and in "<name> is not installed." notes. */
  name: string;
  /** One plain sentence on what the module adds. */
  description: string;
  /** True when the book already holds this module's data; used while no choice is stored. */
  hasData(repos: Repositories): Promise<boolean>;
  /**
   * Id of one of this module's own pages that holds its settings; Settings -> Modules shows a
   * Settings button for it while the module is installed. Absent: no button.
   */
  settingsPageId?: string;
}

/**
 * What a module adds to the Export page. Callers use only INSTALLED modules' hooks (the list
 * passed through `installedOnly`), so a removed module contributes nothing.
 */
export interface ModuleExporter {
  /** Accounts to leave out of the export, with the reason shown in the skipped list. */
  skipAccounts?(repos: Repositories): Promise<ExportAccountSkip[]>;
  /** Extra IIF list sections (such as customers) and notes for the date range. */
  iifLists?(repos: Repositories, request: ExportRequest): Promise<IifExtraBlocks>;
}

/** What a module adds to the Import page: a detected file kind and its embedded review. */
export interface ModuleImporter {
  /** e.g. "investments". */
  id: string;
  /** Shown on the Import page. */
  label: string;
  /** Pure. "primary" makes this importer the detected kind; "alternative" offers it under Not right?. */
  detect(sniff: ImportFileSniff): "primary" | "alternative" | null;
  /** Embedded in the Import page for the chosen files. */
  Review: ComponentType<ModuleImporterReviewProps>;
}

export interface ModuleImporterReviewProps {
  repos: Repositories;
  paths: string[];
  onStage(stage: ImportStage): void;
  onDone(summary: string): void;
  onOpenPage(id: string): void;
  /**
   * True while the host holds the import (a commit is running): the review locks its inputs.
   * Default false.
   */
  busy?: boolean;
  /** The review tells the host a commit started (true) or ended (false), so the host locks too. */
  onBusyChange?(busy: boolean): void;
}

export interface AppModule {
  /** Unique module id. */
  id: string;
  /** Sidebar group the module's pages appear in, placed after the named core group. */
  navGroup: { label: string; after: "Overview" | "Books" | "Insights" | "Data" };
  /** Pages the module adds; ids unique across core and modules. */
  pages: readonly ModulePage[];
  /**
   * Present on a module the user can install or remove per book (Settings -> Modules). Absent:
   * the module is always installed and not listed there.
   */
  install?: ModuleInstall;
  /** Dashboard cards; none when absent. */
  dashboardCards?: readonly ModuleCard[];
  /** Register toolbar actions; none when absent. */
  registerActions?: readonly ModuleRegisterAction[];
  /** Per-category settings; none when absent. */
  categorySettings?: readonly ModuleCategorySetting[];
  /** Chat assistant; none when absent. */
  assistant?: ModuleAssistant;
  /** Transaction editors for the register; none when absent. */
  transactionEditors?: readonly ModuleTransactionEditor[];
  /** Export hooks; none when absent. */
  exporter?: ModuleExporter;
  /** Import page hook; none when absent. */
  importer?: ModuleImporter;
}
