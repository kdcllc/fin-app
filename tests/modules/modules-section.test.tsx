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
vi.mock("../../src/modules/business/invoice-files", () => ({
  archiveInvoiceDocuments: vi.fn(),
  attachInvoiceFile: vi.fn(),
  deleteInvoiceFiles: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(async () => {}),
  openUrl: vi.fn(async () => {}),
}));

vi.mock("../../src/modules/use-installed-modules", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/modules/use-installed-modules")>();
  return { ...actual, notifyModulesChanged: vi.fn(actual.notifyModulesChanged) };
});
import { BookReadOnlyContext } from "../../src/book-access";
import { moduleInstalledKey, type Repositories } from "../../src/core";
import { SettingsPage } from "../../src/pages/SettingsPage";
import { notifyModulesChanged } from "../../src/modules/use-installed-modules";
import { ModulesSection } from "../../src/pages/settings/ModulesSection";
import type { AppSettings } from "../../src/settings";
import { openTestDb, type TestDb } from "../support/test-db";

// Invented data only; the book is a temporary in-memory database.
let t: TestDb;
beforeEach(() => {
  vi.mocked(notifyModulesChanged).mockClear();
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

const BUSINESS = "Business";
const PRIVACY = "Privacy (data brokers)";
const INVESTMENTS = "Investments";

function card(name: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(
    `[data-module="${{ [BUSINESS]: "business", [PRIVACY]: "data-brokers", [INVESTMENTS]: "investments" }[name]}"]`,
  );
  if (el === null) throw new Error(`no card for ${name}`);
  return el;
}

async function stored(id: string): Promise<unknown> {
  return t.repos.bookSettings.get(moduleInstalledKey(id));
}

describe("ModulesSection", () => {
  it("lists the three installable modules in built-in order, never Bills or Receipts", async () => {
    render(<ModulesSection repos={t.repos} />);
    await screen
      .findByText("Not installed", { selector: ".modules-status", exact: true })
      .catch(() => null);
    const rows = [...document.querySelectorAll<HTMLElement>("[data-module]")];
    expect(rows.map((r) => r.dataset.module)).toEqual(["business", "investments", "data-brokers"]);
    expect(screen.queryByText(/Insurance|Receipts|Bills/)).toBeNull();
    for (const row of rows) {
      expect(within(row).getByRole("status").textContent).toBe("Not installed");
      expect(within(row).getByRole("button", { name: "Install" })).toBeTruthy();
    }
  });

  it("installs on one click without a confirm, stores the choice and notifies the shell", async () => {
    const user = userEvent.setup();
    render(<ModulesSection repos={t.repos} />);
    await user.click(
      await within(await waitForCard(BUSINESS)).findByRole("button", { name: "Install" }),
    );
    await screen.findByText("Business installed.");
    expect(await stored("business")).toBe(true);
    expect(notifyModulesChanged).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(within(card(BUSINESS)).getByRole("status").textContent).toBe("Installed"),
    );
    expect(within(card(BUSINESS)).getByRole("button", { name: "Remove" })).toBeTruthy();
  });

  it("asks before removing, then hides the module and deletes nothing", async () => {
    await t.repos.privacyMembers.create({
      full_name: "Avery Example",
      consent: "self",
      addresses: [],
      phones: [],
      emails: [],
      relatives: [],
      other_names: [],
      birth_year: null,
    });
    const user = userEvent.setup();
    render(<ModulesSection repos={t.repos} />);
    // Derived from its data: installed without any stored choice.
    await waitFor(() =>
      expect(within(card(PRIVACY)).getByRole("status").textContent).toBe("Installed"),
    );
    expect(await stored("data-brokers")).toBeUndefined();

    await user.click(within(card(PRIVACY)).getByRole("button", { name: "Remove" }));
    expect(
      screen.getByText(
        "Remove Privacy (data brokers)? Its pages, cards and assistant tools are hidden. Nothing is deleted; install it again to see its data.",
      ),
    ).toBeTruthy();
    expect(notifyModulesChanged).not.toHaveBeenCalled();
    expect(await stored("data-brokers")).toBeUndefined();

    await user.click(screen.getByRole("button", { name: "Remove" }));
    await screen.findByText("Privacy (data brokers) removed.");
    expect(await stored("data-brokers")).toBe(false);
    expect(notifyModulesChanged).toHaveBeenCalledTimes(1);
    expect(await t.repos.privacyMembers.list()).toHaveLength(1);
    await waitFor(() =>
      expect(within(card(PRIVACY)).getByRole("status").textContent).toBe("Not installed"),
    );
  });

  it("cancel leaves the module installed and writes nothing", async () => {
    await t.repos.bookSettings.set(moduleInstalledKey("investments"), true);
    const user = userEvent.setup();
    render(<ModulesSection repos={t.repos} />);
    await waitFor(() =>
      expect(within(card(INVESTMENTS)).getByRole("status").textContent).toBe("Installed"),
    );
    await user.click(within(card(INVESTMENTS)).getByRole("button", { name: "Remove" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/Nothing is deleted/)).toBeNull();
    expect(await stored("investments")).toBe(true);
    expect(notifyModulesChanged).not.toHaveBeenCalled();
    expect(within(card(INVESTMENTS)).getByRole("status").textContent).toBe("Installed");
  });

  it("shows the error inline and leaves the status unchanged when the write fails", async () => {
    const failing = {
      ...t.repos,
      bookSettings: {
        ...t.repos.bookSettings,
        set: async () => {
          throw new Error("disk is full");
        },
      },
    } as Repositories;
    const user = userEvent.setup();
    render(<ModulesSection repos={failing} />);
    await user.click(
      await within(await waitForCard(BUSINESS)).findByRole("button", { name: "Install" }),
    );
    expect((await screen.findByRole("alert")).textContent).toContain("disk is full");
    expect(notifyModulesChanged).not.toHaveBeenCalled();
    expect(within(card(BUSINESS)).getByRole("status").textContent).toBe("Not installed");
    expect(screen.queryByText("Business installed.")).toBeNull();
  });

  it("disables every button with the reason when the book is read-only", async () => {
    render(
      <BookReadOnlyContext.Provider value={true}>
        <ModulesSection repos={t.repos} />
      </BookReadOnlyContext.Provider>,
    );
    await waitForCard(BUSINESS);
    expect(screen.getByText(/This book is read-only/)).toBeTruthy();
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(3);
    for (const b of buttons) expect((b as HTMLButtonElement).disabled).toBe(true);
  });

  it("also honours the readOnly prop", async () => {
    render(<ModulesSection repos={t.repos} readOnly />);
    await waitForCard(BUSINESS);
    for (const b of screen.getAllByRole("button"))
      expect((b as HTMLButtonElement).disabled).toBe(true);
  });
});

async function waitForCard(name: string): Promise<HTMLElement> {
  await waitFor(() => expect(() => card(name)).not.toThrow());
  return card(name);
}

function makeSettings(): AppSettings {
  return {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    backups: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
}

describe("Settings page, Modules tab", () => {
  it("lists Business, Privacy and Investments with statuses that follow stored and derived state", async () => {
    await t.repos.bookSettings.set(moduleInstalledKey("investments"), true); // stored choice
    await t.repos.bookSettings.set("modules.data-brokers.off", true); // legacy off
    await t.repos.privacyMembers.create({
      full_name: "Avery Example",
      consent: "self",
      addresses: [],
      phones: [],
      emails: [],
      relatives: [],
      other_names: [],
      birth_year: null,
    });
    const user = userEvent.setup();
    render(
      <SettingsPage
        settings={makeSettings()}
        onUpdate={async () => {}}
        repos={t.repos}
        onOpenPage={vi.fn()}
      />,
    );
    const tabs = await screen.findByRole("tablist", { name: "Settings sections" });
    await user.click(within(tabs).getByRole("tab", { name: "Modules" }));

    await waitFor(() =>
      expect(within(card(INVESTMENTS)).getByRole("status").textContent).toBe("Installed"),
    );
    const rows = [...document.querySelectorAll<HTMLElement>("[data-module]")];
    expect(rows.map((r) => r.dataset.module)).toEqual(["business", "investments", "data-brokers"]);
    for (const [row, name] of [
      [card(BUSINESS), BUSINESS],
      [card(INVESTMENTS), INVESTMENTS],
      [card(PRIVACY), PRIVACY],
    ] as const) {
      expect(row.closest("section, div.card, article")?.textContent ?? "").toContain(name);
    }
    expect(screen.queryByText(/Insurance|Receipts|Bills/)).toBeNull();
    // Business: no business, no stored choice -> derived false.
    expect(within(card(BUSINESS)).getByRole("status").textContent).toBe("Not installed");
    // Privacy: has a member, but the legacy off switch says removed.
    expect(within(card(PRIVACY)).getByRole("status").textContent).toBe("Not installed");

    // Settings buttons show only for installed modules; no module adds a tab to Settings.
    expect(within(card(INVESTMENTS)).getByRole("button", { name: /settings/i })).toBeTruthy();
    expect(within(card(BUSINESS)).queryByRole("button", { name: /settings/i })).toBeNull();
    expect(within(card(PRIVACY)).queryByRole("button", { name: /settings/i })).toBeNull();
    await user.click(within(card(BUSINESS)).getByRole("button", { name: "Install" }));
    await screen.findByText("Business installed.");
    expect(within(card(BUSINESS)).getByRole("button", { name: /settings/i })).toBeTruthy();
    expect(within(tabs).queryByRole("tab", { name: "Business" })).toBeNull();
  });
});
