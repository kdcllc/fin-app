// @vitest-environment jsdom
import React from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import type { AppSettings } from "../../src/settings";
import type { Repositories } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

// ---- external-boundary mocks (no network, no Tauri runtime) ----
vi.mock("echarts", () => ({
  init: vi.fn(() => ({
    setOption: vi.fn(),
    dispose: vi.fn(),
    resize: vi.fn(),
    getDataURL: vi.fn(() => "data:image/png;base64,AA=="),
  })),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(async () => {}) }));
vi.mock("../../src/backup", () => ({
  backupNow: vi.fn(async () => ({ status: "skipped" })),
  listBackups: vi.fn(async () => []),
  restoreBackup: vi.fn(async () => {}),
  runScheduledBackupIfDue: vi.fn(async () => ({ status: "skipped", reason: "disabled" })),
}));
vi.mock("../../src/updater", () => ({
  checkForUpdate: vi.fn(async () => ({ status: "up-to-date" })),
  downloadAndInstall: vi.fn(async () => {}),
  getAppVersion: vi.fn(async () => "0.0.0"),
  relaunch: vi.fn(async () => {}),
}));
vi.mock("../../src/settings", () => ({
  loadSettings: vi.fn(async () => ({
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  })),
  updateSettings: vi.fn(async () => ({})),
}));
vi.mock("../../src/gnucash-book", () => ({
  gnucashReadBook: vi.fn(async () => null),
  loadGnucashBookState: vi.fn(async () => ({
    bookPath: null,
    linkedAt: null,
  })),
  updateGnucashBookState: vi.fn(async () => ({})),
  gnucashProbeBook: vi.fn(async () => null),
  gnucashListAccounts: vi.fn(async () => []),
  gnucashListTransactions: vi.fn(async () => ({ transactions: [] })),
}));
vi.mock("../../src/llm-bridge", () => ({
  llmStatus: vi.fn(async () => ({
    reachable: false,
    version: null,
    baseUrl: "http://127.0.0.1:11434",
    localOnly: "unknown",
    error: null,
  })),
  llmListModels: vi.fn(async () => []),
  llmLoadedModels: vi.fn(async () => []),
  hardwareProfile: vi.fn(async () => ({ totalRamBytes: 0, gpus: [] })),
  createOllamaProvider: vi.fn(),
  createReadonlySqlPort: vi.fn(),
}));
vi.mock("../../src/ai-settings", async () => {
  const actual =
    await vi.importActual<typeof import("../../src/ai-settings")>("../../src/ai-settings");
  const settings = {
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 16384,
    sqlToolEnabled: false,
  };
  return {
    ...actual,
    DEFAULT_AI_SETTINGS: settings,
    loadAiSettings: async () => settings,
    saveAiSettings: async () => {},
  };
});

import { DashboardPage } from "../../src/pages/DashboardPage";
import { AccountsPage } from "../../src/pages/AccountsPage";
import { RegisterPage } from "../../src/pages/RegisterPage";
import { BillsGridPage } from "../../src/pages/BillsGridPage";
import { PaymentsPage } from "../../src/pages/PaymentsPage";
import { ReportsPage } from "../../src/pages/ReportsPage";
import { ChatPage } from "../../src/pages/ChatPage";
import { ImportPage } from "../../src/pages/ImportPage";
import { StatementsPage } from "../../src/pages/StatementsPage";
import { EntityManagementPage } from "../../src/pages/EntityManagementPage";
import { GnuCashImportPanel } from "../../src/pages/gnucash/GnuCashImportPanel";
import { GnuCashSetupSection } from "../../src/pages/gnucash/GnuCashSetupSection";
import { HelpPage } from "../../src/pages/HelpPage";
import { SettingsPage } from "../../src/pages/SettingsPage";
import { ReconcilePage } from "../../src/pages/ReconcilePage";

let t: TestDb;
let checkingId: number;
let repos: Repositories;

const settings: AppSettings = {
  bookPath: "/tmp/fin-app/fin-app.db",
  bookMode: "local",
  lastSharedPath: null,
  defaultYear: null,
  backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
};

interface PageCase {
  name: string;
  render: () => React.ReactElement;
}

const noop = () => {};
const pages: PageCase[] = [
  { name: "Dashboard", render: () => <DashboardPage repos={repos} /> },
  {
    name: "Accounts",
    render: () => <AccountsPage repos={repos} onOpenRegister={noop} onReconcile={noop} />,
  },
  {
    name: "Register",
    render: () => (
      <RegisterPage
        repos={repos}
        initialAccountId={checkingId}
        onReconcile={noop}
        onOpenRegister={noop}
      />
    ),
  },
  { name: "Bills Grid", render: () => <BillsGridPage repos={repos} /> },
  { name: "Payments", render: () => <PaymentsPage repos={repos} /> },
  { name: "Reports", render: () => <ReportsPage repos={repos} /> },
  { name: "Ask", render: () => <ChatPage repos={repos} /> },
  { name: "Import", render: () => <ImportPage repos={repos} onBusyChange={noop} /> },
  {
    name: "Statements",
    render: () => <StatementsPage repos={repos} onBusyChange={noop} onReconcile={noop} />,
  },
  { name: "Manage Entities", render: () => <EntityManagementPage repos={repos} /> },
  {
    name: "GnuCash settings",
    render: () => (
      <section>
        <h1>GnuCash settings</h1>
        <GnuCashSetupSection repos={repos} />
      </section>
    ),
  },
  {
    name: "GnuCash import",
    render: () => (
      <section>
        <h1>Import</h1>
        <GnuCashImportPanel
          db={t.db}
          repos={repos}
          paths={["/tmp/sample-book.gnucash"]}
          onStageChange={noop}
        />
      </section>
    ),
  },
  { name: "Help", render: () => <HelpPage repos={repos} params={null} onOpenPage={noop} /> },
  {
    name: "Settings",
    render: () => (
      <SettingsPage
        settings={settings}
        onUpdate={async () => {}}
        appBusy={false}
        onBusyChange={noop}
      />
    ),
  },
  {
    name: "Reconcile",
    render: () => <ReconcilePage repos={repos} accountId={checkingId} onClose={noop} />,
  },
];

const themes = ["light", "dark"] as const;
const densities = ["comfortable", "compact"] as const;
const combos = themes.flatMap((theme) => densities.map((density) => ({ theme, density })));

beforeAll(async () => {
  t = openTestDb();
  repos = t.repos;
  const root = await repos.ledger.getSystemAccount("root_asset");
  const checking = await repos.ledger.insertAccount({
    name: "Checking M",
    type: "ASSET",
    subtype: "bank",
    parent_id: root!.id,
  });
  checkingId = checking.id;
});

afterAll(() => t.close());

let errorSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  errorSpy.mockRestore();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-density");
});

const NAMED_ROLES = [
  "button",
  "textbox",
  "combobox",
  "checkbox",
  "radio",
  "spinbutton",
  "switch",
  "searchbox",
  "listbox",
  "slider",
];
const ROLELESS_INPUT =
  ".ui-date-input__field, input[type=file], input[type=time], input[type=month]";

/** Collect elements of `role` whose accessible name is empty (via Testing Library's name matching). */
function unnamed(root: HTMLElement, role: string): string[] {
  const all = within(root).queryAllByRole(role);
  const named = new Set(within(root).queryAllByRole(role, { name: /\S/ }));
  return all.filter((el) => !named.has(el)).map((el) => `${role}: ${el.outerHTML.slice(0, 120)}`);
}

function unlabelledRoleless(root: HTMLElement): string[] {
  return Array.from(root.querySelectorAll<HTMLInputElement>(ROLELESS_INPUT))
    .filter(
      (el) =>
        !(el.labels && el.labels.length) &&
        !el.getAttribute("aria-label") &&
        !el.getAttribute("aria-labelledby"),
    )
    .map((el) => `input: ${el.outerHTML.slice(0, 120)}`);
}

describe.each(pages)("$name page under theme and density matrix", ({ render: build }) => {
  it.each(combos)("renders cleanly in $theme / $density", async ({ theme, density }) => {
    document.documentElement.setAttribute("data-theme", theme);
    document.documentElement.setAttribute("data-density", density);

    const view = render(build());
    // wait for the page's first async load to settle into its h1
    await screen.findByRole("heading", { level: 1 });
    await waitFor(() => {
      expect(view.container.querySelector('[aria-busy="true"]')).toBeNull();
    });

    expect(document.documentElement.getAttribute("data-theme")).toBe(theme);
    expect(document.documentElement.getAttribute("data-density")).toBe(density);

    expect(within(view.container).getAllByRole("heading", { level: 1 })).toHaveLength(1);

    const missing = [
      ...NAMED_ROLES.flatMap((role) => unnamed(view.container, role)),
      ...unlabelledRoleless(view.container),
    ];
    expect(missing).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
