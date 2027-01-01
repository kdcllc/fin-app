// @vitest-environment jsdom
/**
 * A category's business setting, from the suggestion in Business settings to the three business
 * reports and Manage Entities, through the REAL App shell over a temp book. Only Tauri bridges
 * and external services are mocked. All data is invented.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "./support/typed-mock";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createBusiness, updateBusiness, type Repositories } from "../src/core";
import type { AppSettings } from "../src/settings";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let repos: Repositories;
let persistedSettings: AppSettings;
const update = vi.hoisted(() => ({ result: { status: "none" } as { status: string } }));
const openBookMock = mockTaking<[string]>()(async () => ({ db: t.db, repos: t.repos }));

vi.mock("../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: (path: string) => openBookMock(path),
}));
vi.mock("../src/backup", () => ({
  backupNow: vi.fn(),
  listBackups: vi.fn(async () => []),
  restoreBackup: vi.fn(async () => {}),
  runScheduledBackupIfDue: vi.fn(async () => ({ status: "skipped", reason: "disabled" })),
}));
vi.mock("../src/updater", () => ({
  checkForUpdate: vi.fn(async () => update.result),
  downloadAndInstall: vi.fn(),
  getAppVersion: vi.fn(async () => "0.0.0"),
  relaunch: vi.fn(async () => ({ status: "ok" })),
}));
vi.mock("../src/settings", () => ({
  DEFAULT_BACKUPS: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  loadSettings: async () => ({ ...persistedSettings, backups: { ...persistedSettings.backups } }),
  updateSettings: async (patch: Partial<AppSettings>) => ({ ...persistedSettings, ...patch }),
}));
vi.mock("../src/llm-bridge", () => ({
  llmStatus: async () => {
    throw { kind: "unreachable", message: "connection refused" };
  },
  llmListModels: async () => [],
  llmLoadedModels: async () => [],
  hardwareProfile: async () => {
    throw { kind: "protocol", message: "no hardware" };
  },
  createOllamaProvider: vi.fn(),
  createReadonlySqlPort: () => null,
}));
vi.mock("../src/ai-settings", async () => {
  const actual = await vi.importActual<typeof import("../src/ai-settings")>("../src/ai-settings");
  return {
    ...actual,
    loadAiSettings: async () => ({
      baseUrl: "http://127.0.0.1:11434",
      primaryModel: null,
      numCtx: 16384,
      sqlToolEnabled: false,
    }),
  };
});
vi.mock("echarts", () => ({
  init: vi.fn(() => ({
    setOption: vi.fn(),
    dispose: vi.fn(),
    resize: vi.fn(),
    getDataURL: vi.fn(() => "data:image/png;base64,AA=="),
  })),
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: async () => "/home/test/.config/fin-app/",
  join: async (a: string, b: string) => `${a}/${b}`,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(async () => {}) }));

/** The app loads its update check once per module instance, so every test gets fresh modules. */
let rtl: typeof import("@testing-library/react");
async function freshApp() {
  vi.resetModules();
  rtl = await import("@testing-library/react");
  const App = (await import("../src/App")).default;
  return { App, ...rtl };
}

type User = ReturnType<typeof userEvent.setup>;

async function goTo(user: User, label: string) {
  const nav = screen.getByRole("navigation", { name: "Main" });
  await user.click(await within(nav).findByRole("button", { name: label }));
}

async function root(role: string): Promise<number> {
  return (
    await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [role])
  )[0].id;
}

async function account(
  name: string,
  type: "ASSET" | "INCOME" | "EXPENSE",
  rootRole: string,
): Promise<number> {
  const subtype = type === "ASSET" ? "bank" : null;
  return (
    await repos.ledger.insertAccount({ name, type, subtype, parent_id: await root(rootRole) })
  ).id;
}

async function txn(date: string, debit: number, credit: number, cents: number): Promise<number> {
  return (
    await repos.ledger.insertTransaction({
      date,
      payee_id: null,
      splits: [
        { account_id: debit, amount_cents: cents },
        { account_id: credit, amount_cents: -cents },
      ],
    })
  ).id;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
  t = openTestDb();
  repos = t.repos;
  update.result = { status: "none" };
  persistedSettings = {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
  openBookMock.mockClear();
});

afterEach(() => {
  cleanup();
  rtl?.cleanup();
  vi.useRealTimers();
  t.close();
});

describe("category business setting through the app", () => {
  it("accepts a suggestion, moves the three reports, then follows a change made in Manage Entities", async () => {
    const user = userEvent.setup();
    const personal = await account("Home Checking", "ASSET", "root_asset");
    const travel = await account("Business Travel", "EXPENSE", "root_expense");
    const alpha = (await createBusiness(repos, { name: "Alpha Works" })).id;
    const beta = (await createBusiness(repos, { name: "Beta Works" })).id;
    for (const id of [alpha, beta]) {
      await updateBusiness(repos, id, {
        legal_structure: "sole_proprietor",
        tax_treatment: "schedule_c",
      });
    }
    await txn("2026-06-01", travel, personal, 12_50);
    await txn("2026-06-02", travel, personal, 40_00);

    const { App, render, waitFor } = await freshApp();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });

    // --- Business settings: accept the suggestion for Beta
    await goTo(user, "Business settings");
    await user.click(await screen.findByRole("tab", { name: "Categories" }));
    const panel = await screen.findByRole("region", { name: "Suggested categories" });
    await user.selectOptions(within(panel).getByLabelText("Which business?"), "Beta Works");
    await user.click(within(panel).getByRole("button", { name: "Mark as business" }));
    await screen.findByText("Marked 1 category as Always Beta Works.");
    expect(
      (await repos.businessFinance.listCategoryRules()).find((r) => r.account_id === travel)
        ?.business_id,
    ).toBe(beta);

    // --- Reports for Beta: the same $52.50 in Profit & loss, Expenses and Tax
    await goTo(user, "Business Reports");
    const pick = async (name: string) =>
      user.selectOptions(await screen.findByRole("combobox", { name: "Business" }), name);
    await pick("Beta Works");
    const figures = () => screen.getByLabelText("Profit and loss figures");
    await waitFor(() =>
      expect(within(figures()).getByText("Expenses").nextElementSibling?.textContent).toBe(
        "$52.50",
      ),
    );
    await user.click(screen.getByRole("tab", { name: "Expenses" }));
    await waitFor(() => expect(screen.getByText(/Total expenses/).textContent).toContain("$52.50"));
    await user.click(screen.getByRole("tab", { name: "Tax" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Tax line totals").textContent).toContain("$52.50"),
    );

    // --- Manage Entities: send the category to Alpha instead
    await goTo(user, "Manage Entities");
    await user.click(await screen.findByRole("tab", { name: "Categories" }));
    await user.click(await screen.findByRole("option", { name: "Business Travel" }));
    await user.click(await screen.findByRole("button", { name: "Edit Business Travel" }));
    await user.selectOptions(await screen.findByLabelText("Purpose"), "Alpha Works");
    await user.click(screen.getByRole("button", { name: "Save category" }));
    await waitFor(async () =>
      expect(
        (await repos.businessFinance.listCategoryRules()).find((r) => r.account_id === travel)
          ?.business_id,
      ).toBe(alpha),
    );

    // --- The Expenses report of Alpha shows it, the one of Beta no longer does
    await goTo(user, "Business Reports");
    await pick("Alpha Works");
    await user.click(await screen.findByRole("tab", { name: "Expenses" }));
    await waitFor(() => expect(screen.getByText(/Total expenses/).textContent).toContain("$52.50"));
    await pick("Beta Works");
    await waitFor(() => expect(screen.queryByText(/Total expenses/)).toBeNull());
  }, 20_000);
  it("shows a setting changed in account details in an open Categories tab, keeping search and selection", async () => {
    const user = userEvent.setup();
    const travel = await account("Business Travel", "EXPENSE", "root_expense");
    await account("Office Supplies", "EXPENSE", "root_expense");
    const bank = await account("Home Checking", "ASSET", "root_asset");
    await txn("2026-06-01", travel, bank, 12_50);
    const alpha = (await createBusiness(repos, { name: "Alpha Works" })).id;
    await updateBusiness(repos, alpha, {
      legal_structure: "sole_proprietor",
      tax_treatment: "schedule_c",
    });

    const { App, render, waitFor } = await freshApp();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });

    // A register tab for the category stays open while the pinned tab shows Business settings.
    await user.keyboard("{Control>}k{/Control}");
    await user.type(
      await screen.findByRole("combobox", { name: "Search pages and accounts" }),
      "Business Travel",
    );
    await user.keyboard("{Enter}");
    await goTo(user, "Business settings");
    await user.click(await screen.findByRole("tab", { name: "Categories" }));
    const rowSetting = async () =>
      (
        (await screen.findByRole("combobox", {
          name: /Business setting for .*Business Travel/,
        })) as HTMLSelectElement
      ).selectedOptions[0].text;
    expect(await rowSetting()).toBe("Automatic");
    await user.type(screen.getByRole("searchbox", { name: "Search categories" }), "travel");
    await user.click(screen.getByRole("checkbox", { name: /Pick .*Business Travel/ }));
    const pinned = screen.getByRole("tab", { name: /Business settings/ });

    // Change the setting in the register tab's account details.
    const strip = screen.getByRole("tablist", { name: "Open pages" });
    await user.click(within(strip).getByRole("tab", { name: /Business Travel/ }));
    await user.click(await screen.findByRole("button", { name: "Account details" }));
    await user.selectOptions(
      await screen.findByLabelText("Business use of Business Travel"),
      "Always Alpha Works",
    );
    await waitFor(async () =>
      expect(
        (await repos.businessFinance.listCategoryRules()).find((r) => r.account_id === travel)
          ?.business_id,
      ).toBe(alpha),
    );
    await user.keyboard("{Escape}");

    await user.click(pinned);
    await waitFor(async () => expect(await rowSetting()).toBe("Always Alpha Works"));
    expect(
      (screen.getByRole("searchbox", { name: "Search categories" }) as HTMLInputElement).value,
    ).toBe("travel");
    expect(
      (screen.getByRole("checkbox", { name: /Pick .*Business Travel/ }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    expect(screen.getByText("1 selected")).toBeTruthy();
  }, 20_000);
});
