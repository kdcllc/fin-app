// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../src/backup", () => ({
  backupNow: vi.fn(),
  listBackups: vi.fn(async () => []),
  restoreBackup: vi.fn(),
}));
vi.mock("../../src/updater", () => ({
  checkForUpdate: vi.fn(async () => ({ status: "up-to-date" })),
  downloadAndInstall: vi.fn(),
  getAppVersion: vi.fn(async () => "0.1.1"),
  relaunch: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return { get: async () => undefined, set: async () => undefined, save: async () => undefined };
  }),
}));
vi.mock("../../src/llm-bridge", () => ({
  llmStatus: async () => ({
    reachable: false,
    version: null,
    baseUrl: "http://127.0.0.1:11434",
    localOnly: "unknown",
    error: null,
  }),
  llmListModels: async () => [],
  llmLoadedModels: async () => [],
  hardwareProfile: async () => null,
}));
vi.mock("../../src/ai-settings", () => ({
  DEFAULT_AI_SETTINGS: {
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 16384,
    sqlToolEnabled: false,
  },
  loadAiSettings: async () => ({
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 16384,
    sqlToolEnabled: false,
  }),
  saveAiSettings: async () => {},
  validateAiSettings: () => ({ ok: true }),
}));
vi.mock("../../src/modules/data-brokers/ipc", () => ({
  tavilyKeyStatus: async () => ({ stored: false }),
  tavilySetKey: vi.fn(),
  tavilyClearKey: vi.fn(),
  tavilySearch: vi.fn(),
  readExport: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(async () => {}),
  openUrl: vi.fn(async () => {}),
}));

import { Settings } from "lucide-react";
import { createBrokerageAccount, moduleInstalledKey } from "../../src/core";
import { BUILT_IN_MODULES } from "../../src/modules/built-in";
import { businessModule } from "../../src/modules/business";
import { dataBrokersModule } from "../../src/modules/data-brokers";
import { DataBrokersSettingsPage } from "../../src/modules/data-brokers/DataBrokersSettingsPage";
import { investmentsModule } from "../../src/modules/investments";
import { InvestmentsSettingsPage } from "../../src/modules/investments/InvestmentsSettingsPage";
import { validateModules } from "../../src/modules/registry";
import type { AppModule } from "../../src/modules/types";
import { SettingsPage } from "../../src/pages/SettingsPage";
import { sidebarGroups } from "../../src/shell/page-registry";
import type { AppSettings } from "../../src/settings";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented data only; the book is a temporary in-memory database.
let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

function makeSettings(): AppSettings {
  return {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    backups: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
}

const pageProps = (params: Record<string, unknown> | null = null) => ({
  repos: t.repos,
  onOpenPage: vi.fn(),
  params,
  onModuleChanged: vi.fn(),
});

describe("module settings pages in their sidebar group", () => {
  it.each([
    ["business", "Business", "business-settings"],
    ["investments", "Investments", "investments-settings"],
    ["data-brokers", "Privacy", "data-brokers-settings"],
  ])("%s: its settings page is last in the %s group while installed", (id, group, pageId) => {
    const pages = sidebarGroups(new Set([id])).find((g) => g.label === group)?.pages ?? [];
    expect(pages.at(-1)?.id).toBe(pageId);
    expect(sidebarGroups(new Set()).some((g) => g.label === group)).toBe(false);
    const mod = BUILT_IN_MODULES.find((m) => m.id === id);
    expect(mod?.install?.settingsPageId).toBe(pageId);
  });

  it("labels the new pages", () => {
    const label = (m: AppModule, id: string) => m.pages.find((p) => p.id === id)?.label;
    expect(label(investmentsModule, "investments-settings")).toBe("Investments settings");
    expect(label(dataBrokersModule, "data-brokers-settings")).toBe("Privacy settings");
    expect(label(businessModule, "business-settings")).toBe("Business settings");
  });
});

describe("Investments settings page", () => {
  it("renders the setup and retirement sections in order, with their ids", async () => {
    render(<InvestmentsSettingsPage {...pageProps()} />);
    expect(screen.getByRole("heading", { level: 1, name: "Investments settings" })).toBeTruthy();
    const general = document.getElementById("investments-settings-general")!;
    const retirement = document.getElementById("investments-settings-retirement")!;
    expect(
      general.compareDocumentPosition(retirement) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      await within(general).findByText("Investments are off until you add a brokerage account."),
    ).toBeTruthy();
    expect(await within(retirement).findByText("Contribution limits")).toBeTruthy();
  });

  it("shows live prices once a brokerage exists", async () => {
    await createBrokerageAccount(t.repos, { name: "Invented Brokerage", kind: "brokerage" });
    render(<InvestmentsSettingsPage {...pageProps()} />);
    expect(await screen.findByText(/Brokerage accounts, holdings and prices/)).toBeTruthy();
  });

  it("scrolls the named section into view and ignores an unknown one", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const view = render(<InvestmentsSettingsPage {...pageProps()} />);
    expect(scroll).not.toHaveBeenCalled();
    view.unmount();
    const bad = render(<InvestmentsSettingsPage {...pageProps({ section: "nope" })} />);
    expect(scroll).not.toHaveBeenCalled();
    bad.unmount();
    render(
      <InvestmentsSettingsPage {...pageProps({ section: "investments-settings-retirement" })} />,
    );
    await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
    expect(scroll.mock.contexts[0]).toBe(
      document.getElementById("investments-settings-retirement"),
    );
  });
});

describe("Privacy settings page", () => {
  it("renders the settings, Sightings and delete-all sections", async () => {
    render(<DataBrokersSettingsPage {...pageProps()} />);
    expect(screen.getByRole("heading", { level: 1, name: "Privacy settings" })).toBeTruthy();
    const general = document.getElementById("data-brokers-settings-general")!;
    const sightings = document.getElementById("data-brokers-settings-sightings")!;
    expect(await within(general).findByLabelText("State of residence")).toBeTruthy();
    expect(await within(sightings).findByText("Sightings (optional)")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Delete all Data brokers data/ })).toBeTruthy();
  });

  it("scrolls to the Sightings section", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    render(
      <DataBrokersSettingsPage {...pageProps({ section: "data-brokers-settings-sightings" })} />,
    );
    await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
    expect(scroll.mock.contexts[0]).toBe(
      document.getElementById("data-brokers-settings-sightings"),
    );
  });
});

describe("main Settings page and Modules tab", () => {
  async function openSettings(params?: Record<string, unknown>, onOpenPage = vi.fn()) {
    for (const id of ["business", "investments", "data-brokers"]) {
      await t.repos.bookSettings.set(moduleInstalledKey(id), true);
    }
    render(
      <SettingsPage
        settings={makeSettings()}
        onUpdate={async () => {}}
        repos={t.repos}
        onOpenPage={onOpenPage}
        params={params ?? null}
      />,
    );
    return screen.findByRole("tablist", { name: "Settings sections" });
  }

  it("has no module tabs, and a legacy module settingsTab opens the default tab", async () => {
    const tabs = await openSettings({ settingsTab: "settings-investments" });
    const names = within(tabs)
      .getAllByRole("tab")
      .map((x) => x.textContent);
    expect(names.at(-1)).toBe("Modules");
    for (const gone of ["Business", "Investments", "Retirement", "Data brokers"]) {
      expect(names).not.toContain(gone);
    }
    expect(
      within(tabs).getByRole("tab", { name: "Appearance" }).getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("Settings buttons open each installed module's page and are absent when not installed", async () => {
    const onOpenPage = vi.fn();
    const user = userEvent.setup();
    const tabs = await openSettings(undefined, onOpenPage);
    await user.click(within(tabs).getByRole("tab", { name: "Modules" }));
    for (const [id, pageId] of [
      ["business", "business-settings"],
      ["investments", "investments-settings"],
      ["data-brokers", "data-brokers-settings"],
    ]) {
      const row = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(`[data-module="${id}"]`);
        if (el === null) throw new Error("no row");
        within(el).getByRole("button", { name: /settings$/ });
        return el;
      });
      await user.click(within(row).getByRole("button", { name: /settings$/ }));
      expect(onOpenPage).toHaveBeenLastCalledWith(pageId);
    }
    // Removing Investments hides its Settings button.
    const row = document.querySelector<HTMLElement>('[data-module="investments"]')!;
    await user.click(within(row).getByRole("button", { name: "Remove" }));
    await user.click(within(row).getByRole("button", { name: "Remove" }));
    await screen.findByText("Investments removed.");
    expect(within(row).queryByRole("button", { name: /settings$/ })).toBeNull();
  });
});

describe("validateModules settingsPageId", () => {
  const mod = (id: string, pageIds: string[], settingsPageId?: string): AppModule => ({
    id,
    navGroup: { label: `G-${id}`, after: "Books" },
    pages: pageIds.map((p) => ({ id: p, label: p, icon: Settings, component: () => null })),
    install: { name: id, description: "d", hasData: async () => false, settingsPageId },
  });

  it("rejects a settingsPageId that belongs to another module or to no module", () => {
    expect(() => validateModules([mod("a", ["a1"], "a1")], [])).not.toThrow();
    expect(() => validateModules([mod("a", ["a1"]), mod("b", ["b1"], "a1")], [])).toThrow(/a1/);
    expect(() => validateModules([mod("a", ["a1"], "zz")], [])).toThrow(/zz/);
  });
});
