// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "../support/typed-mock";
import {
  cleanup,
  configure,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../../src/settings";
import type { Database } from "../../src/core";
import { BUILT_IN_MODULES } from "../../src/modules/built-in";
import { moduleInstalledKey } from "../../src/core";
import {
  assistants,
  categorySettings,
  dashboardCards,
  installedOnly,
  modulePages,
  registerActions,
  transactionEditors,
} from "../../src/modules/registry";
import { useInstalledModules } from "../../src/modules/use-installed-modules";
import { openTestDb, type TestDb } from "../support/test-db";

// Diagnosis of the old "flaky under full-suite load" report (follow-ups D15/D19): nearly every
// test mounts the whole App (1.3 s to 3.3 s alone), which overran the 5 s test limit and the
// 1 s findBy/waitFor default on a loaded runner. There is no order or shared-state dependence
// (each test opens its own book), so the fix is explicit limits here, not a retry.
vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 10_000 });

let t: TestDb;
let persistedSettings: AppSettings;
const openBookMock = mockTaking<[string]>()(async () => ({ db: t.db as Database, repos: t.repos }));

vi.mock("../../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: (path: string) => openBookMock(path),
}));
vi.mock("../../src/backup", () => ({
  backupNow: vi.fn(),
  listBackups: vi.fn(async () => []),
  restoreBackup: vi.fn(async () => {}),
  runScheduledBackupIfDue: vi.fn(async () => ({ status: "skipped", reason: "disabled" })),
}));
vi.mock("../../src/settings", () => ({
  DEFAULT_BACKUPS: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  loadSettings: async () => ({ ...persistedSettings, backups: { ...persistedSettings.backups } }),
  updateSettings: async (patch: Partial<AppSettings>) => ({ ...persistedSettings, ...patch }),
}));
vi.mock("../../src/updater", () => ({
  checkForUpdate: vi.fn(async () => ({ status: "up-to-date" })),
  downloadAndInstall: vi.fn(),
  getAppVersion: vi.fn(async () => "0.1.1"),
  relaunch: vi.fn(),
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
vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(async () => {}),
  openUrl: vi.fn(async () => {}),
}));

vi.mock("../../src/pages/HelpPage", () => ({
  HelpPage: (props: { onOpenPage?: (id: string) => void }) => (
    <section className="page">
      <h1>Help</h1>
      {["invoices", "investments-portfolio", "data-brokers-family"].map((id) => (
        <button key={id} type="button" onClick={() => props.onOpenPage?.(id)}>
          {`Go ${id}`}
        </button>
      ))}
    </section>
  ),
}));
vi.mock("../../src/modules/business/pages/InvoicesPage", () => ({
  InvoicesPage: (props: {
    onCloseTab?: () => void;
    onOpenPage: (id: string, opts?: { openInTab?: { key: string; label: string } }) => void;
  }) =>
    props.onCloseTab !== undefined ? (
      <section className="page">
        <p data-testid="tab-invoice">tab body</p>
      </section>
    ) : (
      <section className="page">
        <h1>Invoices</h1>
        <button
          type="button"
          onClick={() =>
            props.onOpenPage("invoices", { openInTab: { key: "7", label: "Invoice INV-7" } })
          }
        >
          Open invoice 7
        </button>
      </section>
    ),
}));

vi.mock("../../src/llm-bridge", () => ({
  llmStatus: async () => ({
    reachable: true,
    version: "0.9.1",
    baseUrl: "http://127.0.0.1:11434",
    localOnly: "on",
    error: null,
  }),
  llmListModels: async () => [
    {
      name: "qwen3.5:9b",
      digest: "x",
      sizeBytes: 6e9,
      capabilities: ["completion", "tools"],
      contextLength: null,
      parameterSize: "9B",
      quantization: "Q4_K_M",
      family: null,
      license: null,
      remote: false,
    },
  ],
  hardwareProfile: async () => ({}),
  llmLoadedModels: async () => [],
  createOllamaProvider: () => ({
    chat: async () => ({ message: { role: "assistant", content: "" }, cancelled: false }),
    cancel: async () => {},
  }),
  createReadonlySqlPort: () => null,
}));
vi.mock("../../src/ai-settings", async () => {
  const actual =
    await vi.importActual<typeof import("../../src/ai-settings")>("../../src/ai-settings");
  return {
    ...actual,
    loadAiSettings: async () => ({
      baseUrl: "http://127.0.0.1:11434",
      primaryModel: "qwen3.5:9b",
      numCtx: 16384,
      sqlToolEnabled: false,
    }),
  };
});

import App from "../../src/App";
import { ChatPage } from "../../src/pages/ChatPage";
import { forgetChat } from "../../src/pages/chat-session";
import { RegisterPage } from "../../src/pages/RegisterPage";
import { createBusiness } from "../../src/core";

type Choice = boolean | undefined;
interface Setup {
  business?: Choice;
  investments?: Choice;
  "data-brokers"?: Choice;
}

beforeEach(() => {
  t = openTestDb();
  persistedSettings = {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
});
afterEach(() => {
  cleanup();
  t.close();
});

async function choose(setup: Setup): Promise<void> {
  for (const [id, v] of Object.entries(setup)) {
    if (v !== undefined) await t.repos.bookSettings.set(moduleInstalledKey(id), v);
  }
}

const ALL_ON: Setup = { business: true, investments: true, "data-brokers": true };
const ALL_OFF: Setup = { business: false, investments: false, "data-brokers": false };

interface ModuleFacts {
  id: "business" | "investments" | "data-brokers";
  group: string;
  pages: string[];
  pageId: string;
  cards: string[];
  tabs: string[];
}

const MODULES: ModuleFacts[] = [
  {
    id: "business",
    group: "Business",
    pages: [
      "Invoices",
      "Estimates",
      "Customers",
      "Time Log",
      "Business Reports",
      "Business settings",
    ],
    pageId: "invoices",
    cards: ["Receivables"],
    tabs: ["Business"],
  },
  {
    id: "investments",
    group: "Investments",
    pages: ["Portfolio", "Securities and prices", "Retirement", "Metals", "Investments settings"],
    pageId: "investments-portfolio",
    cards: ["Portfolio", "Market prices"],
    tabs: ["Investments", "Retirement"],
  },
  {
    id: "data-brokers",
    group: "Privacy",
    pages: ["Family", "Brokers", "Letters", "Replies", "Sightings", "Privacy settings"],
    pageId: "data-brokers-family",
    cards: [],
    tabs: ["Data brokers"],
  },
];

function nav(): HTMLElement {
  return screen.getByRole("navigation", { name: "Main" });
}

async function renderApp(): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole("heading", { level: 1, name: "Dashboard" });
  return user;
}

/** The sidebar group has settled once a module group matches `expected` (or the core ones are up). */
async function settled(expectedGroups: string[]): Promise<void> {
  await waitFor(() => {
    for (const g of ["Business", "Investments", "Privacy"]) {
      const present = screen.queryByRole("group", { name: g }) !== null;
      expect(present).toBe(expectedGroups.includes(g));
    }
  });
}

async function paletteOptions(user: ReturnType<typeof userEvent.setup>): Promise<string[]> {
  await user.click(screen.getByRole("button", { name: "Search pages and accounts" }));
  const dialog = await screen.findByRole("dialog");
  const options = (await within(dialog).findAllByRole("option")).map((o) => o.textContent ?? "");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  return options;
}

async function settingsTabs(user: ReturnType<typeof userEvent.setup>): Promise<string[]> {
  await user.click(within(nav()).getByRole("button", { name: "Settings" }));
  const tabs = await screen.findByRole("tablist", { name: "Settings sections" });
  return within(tabs)
    .getAllByRole("tab")
    .map((x) => x.textContent ?? "");
}

describe.each(MODULES)("gating of $id in the app shell", (m) => {
  it("not installed: sidebar group, palette entries, dashboard cards and settings tab are absent", async () => {
    await choose({ ...ALL_ON, [m.id]: false });
    const user = await renderApp();
    await settled(MODULES.filter((x) => x.id !== m.id).map((x) => x.group));
    expect(screen.queryByRole("group", { name: m.group })).toBeNull();
    for (const label of m.pages) {
      expect(within(nav()).queryByRole("button", { name: label })).toBeNull();
    }
    // Other modules are unaffected.
    expect(screen.queryAllByRole("group").length).toBeGreaterThan(2);

    await user.click(screen.getByRole("button", { name: "Customize" }));
    const main = screen.getByRole("main");
    for (const card of m.cards) expect(within(main).queryByText(card, { exact: true })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Done" }));

    const options = await paletteOptions(user);
    for (const label of m.pages) expect(options.some((o) => o.includes(label))).toBe(false);

    const tabs = await settingsTabs(user);
    for (const tab of m.tabs) expect(tabs).not.toContain(tab);
  });

  it("installed: sidebar group, palette entries and dashboard cards are present; no module tab in Settings", async () => {
    await choose({ ...ALL_OFF, [m.id]: true });
    const user = await renderApp();
    await settled([m.group]);
    const group = screen.getByRole("group", { name: m.group });
    for (const label of m.pages) {
      expect(within(group).getByRole("button", { name: label }).textContent).toContain(label);
    }

    await user.click(screen.getByRole("button", { name: "Customize" }));
    const main = screen.getByRole("main");
    for (const card of m.cards) {
      expect((await within(main).findByText(card, { exact: true })).textContent).toBe(card);
    }
    await user.click(screen.getByRole("button", { name: "Done" }));

    const options = await paletteOptions(user);
    for (const label of m.pages) expect(options.some((o) => o.includes(label))).toBe(true);

    // Module settings are module pages (checked above); the main Settings page has no module tab.
    const tabs = await settingsTabs(user);
    for (const tab of m.tabs) expect(tabs).not.toContain(tab);
  });

  it("not installed: its page id opens the Dashboard; installed: the page opens", async () => {
    await choose({ ...ALL_ON, [m.id]: false });
    const user = await renderApp();
    await settled(MODULES.filter((x) => x.id !== m.id).map((x) => x.group));
    await user.click(within(nav()).getByRole("button", { name: "Help" }));
    await screen.findByRole("heading", { level: 1, name: "Help" });
    await user.click(screen.getByRole("button", { name: `Go ${m.pageId}` }));
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    cleanup();

    await choose({ [m.id]: true });
    const user2 = await renderApp();
    await settled(MODULES.map((x) => x.group));
    await user2.click(within(nav()).getByRole("button", { name: "Help" }));
    await user2.click(await screen.findByRole("button", { name: `Go ${m.pageId}` }));
    await waitFor(() =>
      expect(screen.queryByRole("heading", { level: 1, name: "Dashboard" })).toBeNull(),
    );
  });
});

describe("registry contributions follow the installed state of the real book", () => {
  async function installedIds(setup: Setup): Promise<ReadonlySet<string>> {
    await choose(setup);
    const { result } = renderHook(() => useInstalledModules(t.repos));
    await waitFor(() => expect(result.current.installedIds.size).toBeGreaterThan(0));
    return result.current.installedIds;
  }

  /** Everything one module contributes to the non-page slots, by id. */
  function contributions(id: string) {
    const mod = BUILT_IN_MODULES.find((x) => x.id === id)!;
    return {
      actions: (mod.registerActions ?? []).map((a) => a.id),
      categories: (mod.categorySettings ?? []).map((c) => c.id),
      pages: mod.pages.map((p) => p.id),
      cards: (mod.dashboardCards ?? []).map((c) => c.id),
      editors: (mod.transactionEditors ?? []).map((e) => e.id),
      prefix: mod.assistant?.toolPrefix,
    };
  }

  function visible(ids: ReadonlySet<string>) {
    const mods = installedOnly(BUILT_IN_MODULES, ids);
    return {
      actions: registerActions(mods).map((a) => a.id),
      categories: categorySettings(mods).map((c) => c.id),
      pages: modulePages(mods).map((p) => p.id),
      cards: dashboardCards(mods).map((c) => c.id),
      editors: transactionEditors(mods).map((e) => e.id),
      prefixes: assistants(mods).map((a) => a.toolPrefix),
    };
  }

  it.each(MODULES)(
    "$id: every contribution is absent when removed and present when installed",
    async (m) => {
      const c = contributions(m.id);
      // Guard the premise: the module really contributes something to these slots.
      expect(c.pages.length).toBeGreaterThan(0);
      const off = visible(await installedIds({ ...ALL_ON, [m.id]: false }));
      for (const id of c.pages) expect(off.pages).not.toContain(id);
      for (const id of c.actions) expect(off.actions).not.toContain(id);
      for (const id of c.categories) expect(off.categories).not.toContain(id);
      for (const id of c.cards) expect(off.cards).not.toContain(id);
      for (const id of c.editors) expect(off.editors).not.toContain(id);
      if (c.prefix !== undefined) expect(off.prefixes).not.toContain(c.prefix);
      cleanup();
      t.close();
      t = openTestDb();

      const on = visible(await installedIds({ ...ALL_OFF, [m.id]: true }));
      expect(on.pages).toEqual(expect.arrayContaining(c.pages));
      expect(on.actions).toEqual(expect.arrayContaining(c.actions));
      expect(on.categories).toEqual(expect.arrayContaining(c.categories));
      expect(on.cards).toEqual(expect.arrayContaining(c.cards));
      expect(on.editors).toEqual(expect.arrayContaining(c.editors));
      if (c.prefix !== undefined) expect(on.prefixes).toContain(c.prefix);
    },
  );

  it("business contributes register actions, a category setting and assistant tools; investments an editor", () => {
    expect(contributions("business").actions.length).toBeGreaterThan(0);
    expect(contributions("business").categories).toEqual(["business-use"]);
    expect(contributions("business").prefix).toBe("prepare_");
    expect(contributions("investments").editors).toEqual(["investments"]);
  });

  it("with all three removed only the always-installed Bills, Receipts and ledger assistant contribute", async () => {
    const ids = await installedIds(ALL_OFF);
    expect([...ids].sort()).toEqual(["bills", "ledger-assistant", "receipts"]);
    const v = visible(ids);
    expect(v.actions).toEqual([]);
    expect(v.categories).toEqual([]);
    expect(v.editors).toEqual([]);
    expect(v.cards).toEqual(["bills-due"]);
    expect(v.prefixes.sort()).toEqual(
      ["bills", "ledger-assistant", "receipts"].map((id) => contributions(id).prefix).sort(),
    );
  });
});

describe("Bills and Receipts are always present and not on the Modules screen", () => {
  it("shows Insurance and no Bills or Receipts row with every installable module removed", async () => {
    await choose(ALL_OFF);
    const user = await renderApp();
    await settled([]);
    expect(within(nav()).getByRole("button", { name: "Insurance" }).textContent).toContain(
      "Insurance",
    );
    expect(within(nav()).getByRole("button", { name: "Bills Grid" }).textContent).toContain(
      "Bills Grid",
    );
    expect((await paletteOptions(user)).some((o) => o.includes("Insurance"))).toBe(true);

    await settingsTabs(user);
    await user.click(screen.getByRole("tab", { name: "Modules" }));
    await waitFor(() =>
      expect(
        [...document.querySelectorAll<HTMLElement>("[data-module]")].map((r) => r.dataset.module),
      ).toEqual(["business", "investments", "data-brokers"]),
    );
    expect(document.querySelector('[data-module="bills"]')).toBeNull();
    expect(document.querySelector('[data-module="receipts"]')).toBeNull();
  });
});

describe("Modules screen end to end", () => {
  async function openModules(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(within(nav()).getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("tab", { name: "Modules" }));
    await waitFor(() => expect(document.querySelector('[data-module="business"]')).not.toBeNull());
  }
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-module="${id}"]`)!;

  it("Install shows the sidebar group at once, without reload", async () => {
    await choose(ALL_OFF);
    const user = await renderApp();
    await settled([]);
    await openModules(user);
    await user.click(within(row("investments")).getByRole("button", { name: "Install" }));
    await screen.findByText("Investments installed.");
    await settled(["Investments"]);
    expect(await t.repos.bookSettings.get(moduleInstalledKey("investments"))).toBe(true);
    expect(
      within(screen.getByRole("group", { name: "Investments" })).getByRole("button", {
        name: "Portfolio",
      }).textContent,
    ).toContain("Portfolio");
    expect(openBookMock).toHaveBeenCalledTimes(1);
  });

  it("Remove asks first, then the group disappears and the rows stay in the book", async () => {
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
    const user = await renderApp();
    await settled(["Privacy"]);
    await openModules(user);
    await user.click(within(row("data-brokers")).getByRole("button", { name: "Remove" }));
    expect(screen.queryByText(/Nothing is deleted/)).not.toBeNull();
    expect(screen.queryByRole("group", { name: "Privacy" })).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await settled([]);
    expect(await t.repos.bookSettings.get(moduleInstalledKey("data-brokers"))).toBe(false);
    expect(await t.repos.privacyMembers.list()).toHaveLength(1);
  });

  it("closes an open tab of the module when it is removed", async () => {
    await choose({ ...ALL_OFF, business: true });
    const user = await renderApp();
    await settled(["Business"]);
    await user.click(within(nav()).getByRole("button", { name: "Invoices" }));
    await user.click(await screen.findByRole("button", { name: "Open invoice 7" }));
    const strip = screen.getByRole("tablist", { name: "Open pages" });
    expect(within(strip).getByRole("tab", { name: /Invoice INV-7/ }).textContent).toContain(
      "INV-7",
    );
    expect(screen.getByTestId("tab-invoice").textContent).toBe("tab body");

    await user.click(within(strip).getAllByRole("tab")[0]);
    await user.click(within(nav()).getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("tab", { name: "Modules" }));
    await waitFor(() => expect(row("business")).not.toBeNull());
    await user.click(within(row("business")).getByRole("button", { name: "Remove" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));

    await settled([]);
    await waitFor(() => expect(screen.queryByRole("tab", { name: /Invoice INV-7/ })).toBeNull());
    expect(screen.queryByTestId("tab-invoice")).toBeNull();
  });
});

describe("the Register and Chat pages follow the installed state of Business", () => {
  const BUSINESS_HINT = /Create an invoice for Acme/;

  async function bookWithBusinessAndTransaction(): Promise<number> {
    await createBusiness(t.repos, { name: "Acme" });
    const asset = (await t.repos.ledger.getSystemAccount("root_asset"))!;
    const expense = (await t.repos.ledger.getSystemAccount("root_expense"))!;
    const checking = await t.repos.ledger.insertAccount({
      name: "Test Checking",
      type: "ASSET",
      parent_id: asset.id,
    });
    await t.repos.ledger.insertTransaction({
      date: "2026-03-03",
      payee_id: null,
      memo: "supplies",
      splits: [
        { account_id: checking.id, amount_cents: -1000 },
        { account_id: expense.id, amount_cents: 1000 },
      ],
    });
    return checking.id;
  }

  async function openRegister(accountId: number): Promise<void> {
    render(<RegisterPage repos={t.repos} initialAccountId={accountId} />);
    await screen.findByRole("button", { name: "Show all dates" });
  }

  it("Register shows the Business action while installed and drops it when removed", async () => {
    const accountId = await bookWithBusinessAndTransaction();
    await choose({ business: true });
    await openRegister(accountId);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /^Business…/ })).not.toBeNull(),
    );
    expect(screen.getByRole("button", { name: /^Business…/ }).textContent).toContain("Business…");
    cleanup();

    await choose({ business: false });
    await openRegister(accountId);
    // The installed state loads after the first paint: wait for the settled toolbar.
    await screen.findByRole("button", { name: "Reconcile" });
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Business…/ })).toBeNull());
    expect(screen.queryByRole("button", { name: /^Apply to invoices/ })).toBeNull();
  });

  it("Chat offers the Business assistant hint while installed and omits it when removed", async () => {
    await createBusiness(t.repos, { name: "Acme" });
    await choose({ business: true });
    forgetChat();
    render(<ChatPage repos={t.repos} />);
    expect((await screen.findByText(BUSINESS_HINT)).textContent).toContain("Mark INV-2026-014");
    cleanup();

    await choose({ business: false });
    forgetChat();
    render(<ChatPage repos={t.repos} />);
    await screen.findByRole("group", { name: "Example questions" });
    // Wait past the availability check, then confirm the hint never appears.
    await waitFor(() => expect(screen.queryByText(BUSINESS_HINT)).toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText(BUSINESS_HINT)).toBeNull();
  });
});
