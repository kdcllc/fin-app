// @vitest-environment jsdom
/**
 * Whole-app flows with a second, fictional module (Clubs) added next to Business by replacing only
 * the installed list. The real App runs over a real in-memory book.
 */
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  createCustomer,
  createDraft,
  issueInvoice,
  listBusinesses,
  type LlmChatRequest,
  type LlmChatResult,
  type LlmProvider,
  type LlmStreamEvent,
} from "../../src/core";
import { businessModule } from "../../src/modules/business";
import { businessAssistant } from "../../src/modules/business/assistant";
import type { AppModule } from "../../src/modules/types";
import type { AppSettings } from "../../src/settings";
import {
  CLUBS_HINT,
  CLUBS_PROMPT,
  CLUBS_TOOL_NAME,
  createClubsModule,
  type ClubsControl,
  type ClubsOptions,
} from "../support/sample-module";
import { openTestDb, type TestDb } from "../support/test-db";

// Whole-app flows can pass the 5 s default on a loaded machine.
vi.setConfig({ testTimeout: 20_000 });

const installed = vi.hoisted(() => ({ modules: [] as readonly AppModule[] }));
const llm = vi.hoisted(() => ({ requests: [] as LlmChatRequest[] }));

vi.mock("../../src/modules/built-in", () => ({
  get BUILT_IN_MODULES() {
    return installed.modules;
  },
}));

let t: TestDb;
let persistedSettings: AppSettings;
vi.mock("../../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: async () => ({ db: t.db, repos: t.repos }),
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
vi.mock("../../src/statement-archive-renames", () => ({ startStatementArchiveRenames: vi.fn() }));
vi.mock("../../src/modules/business/invoice-files", () => ({
  archiveInvoiceDocuments: vi.fn(),
  attachInvoiceFile: vi.fn(),
  deleteInvoiceFiles: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));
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
vi.mock("../../src/llm-bridge", () => {
  const provider: LlmProvider = {
    async chat(req: LlmChatRequest, onEvent?: (e: LlmStreamEvent) => void): Promise<LlmChatResult> {
      llm.requests.push(req);
      onEvent?.({ kind: "token", text: "done" });
      return { message: { role: "assistant", content: "done" }, cancelled: false };
    },
    async cancel() {},
  };
  return {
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
    llmLoadedModels: async () => [],
    hardwareProfile: async () => ({}),
    createOllamaProvider: () => provider,
    createReadonlySqlPort: () => null,
  };
});

type User = ReturnType<typeof userEvent.setup>;

beforeEach(() => {
  t = openTestDb();
  llm.requests = [];
  persistedSettings = {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
});

afterEach(() => {
  cleanup();
  installed.modules = [];
  vi.restoreAllMocks();
  t.close();
});

/**
 * Sets the installed list, loads a fresh App (the page registry and the once-per-session flags
 * live at module level), renders it and waits for the Dashboard.
 */
async function openApp(modules: readonly AppModule[]): Promise<User> {
  installed.modules = modules;
  vi.resetModules();
  const App = (await import("../../src/App")).default as ComponentType;
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole("heading", { level: 1, name: "Dashboard" });
  return user;
}

const nav = () => screen.getByRole("navigation", { name: "Main" });
const groupLabels = () =>
  within(nav())
    .queryAllByRole("group")
    .map((g) => g.getAttribute("aria-label"));
const navButtons = (group: string) =>
  within(within(nav()).getByRole("group", { name: group }))
    .getAllByRole("button")
    .filter((b) => !b.classList.contains("nav-group__toggle"))
    .map((b) => b.textContent);
const navButton = (name: string) => within(nav()).getByRole("button", { name });

/** Waits until the sidebar shows exactly these groups. */
async function expectGroups(labels: string[]) {
  await waitFor(() => expect(groupLabels()).toEqual(labels));
}

const BUSINESS_PAGE_LABELS = [
  "Invoices",
  "Estimates",
  "Customers",
  "Time Log",
  "Deposits & Matching",
  "Receivables",
  "Receipts",
  "Business Reports",
  "Business settings",
];

async function seedBusiness() {
  const biz = await createBusiness(t.repos, { name: "Acme Studio", payment_terms_days: 30 });
  const customer = await createCustomer(t.repos, { business_id: biz.id, name: "Alpha Co" });
  const draft = await createDraft(t.repos, {
    business_id: biz.id,
    customer_id: customer.id,
    lines: [
      { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: 10000 },
    ],
  });
  const invoice = await issueInvoice(t.repos, draft.id, { issueDate: "2026-01-05" });
  return { biz, invoice };
}

async function seedChecking() {
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  if (root === null) throw new Error("missing root_asset");
  return t.repos.ledger.insertAccount({
    name: "Checking",
    type: "ASSET",
    subtype: "bank",
    parent_id: root.id,
  });
}

async function openPalette(user: User) {
  await user.keyboard("{Control>}k{/Control}");
  return screen.findByRole("listbox");
}

function clubs(options: ClubsOptions = {}): { module: AppModule; control: ClubsControl } {
  return createClubsModule(options);
}

describe("two modules installed", () => {
  it("places both groups after their core groups, in order", async () => {
    await seedBusiness();
    await openApp([businessModule, clubs().module]);
    await expectGroups(["Overview", "Books", "Business", "Insights", "Clubs", "Data"]);
    expect(navButtons("Business")).toEqual(BUSINESS_PAGE_LABELS);
    expect(navButtons("Clubs")).toEqual(["Clubs roster"]);
    expect(navButtons("Books")).not.toContain("Clubs roster");
  });

  it("lists both modules' pages in the command palette", async () => {
    await seedBusiness();
    const user = await openApp([businessModule, clubs().module]);
    await expectGroups(["Overview", "Books", "Business", "Insights", "Clubs", "Data"]);
    const list = await openPalette(user);
    const options = within(list)
      .getAllByRole("option")
      .map((o) => o.textContent ?? "");
    for (const label of [...BUSINESS_PAGE_LABELS, "Clubs roster"]) {
      expect(options.some((o) => o.includes(label))).toBe(true);
    }
  });

  it("opens the sample page with params from a dashboard link", async () => {
    await seedBusiness();
    const user = await openApp([businessModule, clubs().module]);
    await user.click(await screen.findByRole("button", { name: "Open Chess club roster" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Clubs roster" })).toBeTruthy();
    expect(screen.getByText("Club: Chess")).toBeTruthy();
    // Opening the same page from the sidebar passes no params.
    await user.click(navButton("Dashboard"));
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await expectGroups(["Overview", "Books", "Business", "Insights", "Clubs", "Data"]);
    await user.click(navButton("Clubs roster"));
    expect(await screen.findByText("No club selected")).toBeTruthy();
  });

  it("shows both dashboard cards", async () => {
    await seedBusiness();
    await openApp([businessModule, clubs().module]);
    const clubsCard = await screen.findByRole("region", { name: "Clubs overview" });
    const receivables = await screen.findByText("Accounts receivable");
    expect(
      receivables.compareDocumentPosition(clubsCard) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shows both settings sections, in module order after the core ones", async () => {
    await seedBusiness();
    const user = await openApp([businessModule, clubs().module]);
    await user.click(navButton("Settings"));
    const sections = await screen.findByRole("tablist", { name: "Settings sections" });
    const links = within(sections)
      .getAllByRole("tab")
      .map((a) => a.textContent);
    expect(links.slice(-2)).toEqual(["Business", "Clubs"]);
    expect(await screen.findByText("Clubs settings body")).toBeTruthy();
    expect(
      await screen.findByText(/Business profile, invoice numbering and templates moved/),
    ).toBeTruthy();
  });

  it("shows both register actions in the register toolbar", async () => {
    await seedChecking();
    await seedBusiness();
    const user = await openApp([businessModule, clubs().module]);
    await openRegisterFromPalette(user);
    const toolbar = await screen.findByRole("toolbar", { name: "Register actions" });
    const apply = within(toolbar).getByRole("button", { name: "Apply to invoices" });
    const tag = within(toolbar).getByRole("button", { name: "Tag club" });
    expect(apply.compareDocumentPosition(tag) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("offers both assistants' tools, prompts and hints in the Ask page", async () => {
    await seedBusiness();
    const user = await openApp([businessModule, clubs().module]);
    await expectGroups(["Overview", "Books", "Business", "Insights", "Clubs", "Data"]);
    await user.click(navButton("Ask"));
    expect(await screen.findByText(new RegExp(CLUBS_HINT.slice(0, 20)))).toBeTruthy();
    const input = (await screen.findByRole("textbox", {
      name: "Your question",
    })) as HTMLTextAreaElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    await user.type(input, "hello");
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(llm.requests.length).toBeGreaterThan(0));
    const req = llm.requests[0];
    const toolNames = (req.tools ?? []).map((x) => x.name);
    expect(toolNames).toContain(CLUBS_TOOL_NAME);
    const businessNames = businessAssistant.createTools().map((x) => x.spec.name);
    expect(businessNames.length).toBeGreaterThan(0);
    for (const name of businessNames) expect(toolNames).toContain(name);
    expect(req.messages[0].content).toContain(CLUBS_PROMPT);
  });
});

async function openRegisterFromPalette(user: User) {
  const list = await openPalette(user);
  await user.click(await within(list).findByRole("option", { name: /Checking/ }));
}

describe("module visibility is independent", () => {
  it("hides a module whose check says inactive and keeps the other", async () => {
    await seedBusiness();
    const sample = clubs();
    sample.control.active = false;
    const user = await openApp([businessModule, sample.module]);
    await expectGroups(["Overview", "Books", "Business", "Insights", "Data"]);
    const list = await openPalette(user);
    const options = within(list)
      .getAllByRole("option")
      .map((o) => o.textContent ?? "");
    expect(options.some((o) => o.includes("Clubs roster"))).toBe(false);
    expect(options.some((o) => o.includes("Invoices"))).toBe(true);
  });

  it("hides only the module whose check fails", async () => {
    await seedBusiness();
    const sample = clubs();
    sample.control.failing = true;
    await openApp([businessModule, sample.module]);
    await waitFor(() => expect(sample.control.checks).toBeGreaterThan(0));
    await expectGroups(["Overview", "Books", "Business", "Insights", "Data"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the sample group alone when Business has no active business", async () => {
    await openApp([businessModule, clubs().module]);
    await expectGroups(["Overview", "Books", "Insights", "Clubs", "Data"]);
    expect(navButtons("Clubs")).toEqual(["Clubs roster"]);
  });

  it("hides both groups when neither module is active", async () => {
    const sample = clubs();
    sample.control.active = false;
    await openApp([businessModule, sample.module]);
    await waitFor(() => expect(sample.control.checks).toBeGreaterThan(0));
    await expectGroups(["Overview", "Books", "Insights", "Data"]);
  });
});

describe("no module installed", () => {
  it("opens, works as a core app, and shows no Business text anywhere", async () => {
    await seedChecking();
    // The book holds an active business with an open invoice, so a core page that still rendered
    // Business on its own would show it.
    await seedBusiness();
    const user = await openApp([]);
    await waitFor(() => expect(screen.queryByText("Loading dashboard…")).toBeNull());
    await expectGroups(["Overview", "Books", "Insights", "Data"]);
    expect(
      within(nav()).queryByRole("button", { name: /Business|Invoices|Receivables/ }),
    ).toBeNull();
    expect(screen.queryByText(/business|invoic|receivable/i)).toBeNull();

    // A core page still opens.
    await user.click(navButton("Accounts"));
    expect(await screen.findByRole("heading", { level: 1, name: "Accounts" })).toBeTruthy();

    // Settings: core sections only.
    await user.click(navButton("Settings"));
    const sections = await screen.findByRole("tablist", { name: "Settings sections" });
    const links = within(sections)
      .getAllByRole("tab")
      .map((a) => a.textContent);
    expect(links).toEqual([
      "Appearance",
      "Backups",
      "Updates",
      "Shared book",
      "AI assistant",
      "GnuCash",
      "Security",
      "Modules",
    ]);
    expect(screen.queryByText(/Business|Invoic/)).toBeNull();

    // Register toolbar: no module actions.
    await openRegisterFromPalette(user);
    const toolbar = await screen.findByRole("toolbar", { name: "Register actions" });
    expect(within(toolbar).getByRole("button", { name: "Reconcile" })).toBeTruthy();
    expect(within(toolbar).queryByText(/business|invoic|receivable/i)).toBeNull();
    expect(within(toolbar).queryByRole("button", { name: "Tag club" })).toBeNull();
  });
});

describe("Business lifecycle on a real in-memory book", () => {
  it("installs Business, creates a business, opens an invoice from a link, then archives it", async () => {
    const options: ClubsOptions = {};
    const user = await openApp([businessModule, clubs(options).module]);
    await expectGroups(["Overview", "Books", "Insights", "Clubs", "Data"]);

    // Install Business on the Modules screen, then create the first business in its settings.
    await user.click(navButton("Settings"));
    await user.click(await screen.findByRole("tab", { name: "Modules" }));
    await user.click(await screen.findByRole("button", { name: "Install" }));
    await screen.findByText("Business installed.");
    await expectGroups(["Overview", "Books", "Business", "Insights", "Clubs", "Data"]);
    await user.click(await screen.findByRole("tab", { name: "Business" }));
    await user.click(await screen.findByRole("button", { name: "Set up your business" }));
    await screen.findByRole("heading", { level: 1, name: "Business settings" });
    await screen.findByText("No business yet");
    await user.click(screen.getByRole("button", { name: "Create business" }));
    await user.type(screen.getByLabelText(/Business name/), "Acme Studio");
    await user.click(screen.getByRole("button", { name: "Create business" }));

    expect(navButtons("Business")).toEqual(BUSINESS_PAGE_LABELS);

    // An invoice exists; a link on the Dashboard opens it in the Invoices page.
    const [biz] = await listBusinesses(t.repos);
    const customer = await createCustomer(t.repos, { business_id: biz.id, name: "Alpha Co" });
    const draft = await createDraft(t.repos, {
      business_id: biz.id,
      customer_id: customer.id,
      lines: [
        { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: 10000 },
      ],
    });
    const invoice = await issueInvoice(t.repos, draft.id, { issueDate: "2026-01-05" });
    options.invoiceId = invoice.id;
    await user.click(navButton("Dashboard"));
    await user.click(await screen.findByRole("button", { name: "Open club dues invoice" }));
    await screen.findByRole("heading", { level: 1, name: "Invoices" });
    expect(await screen.findAllByText(new RegExp(invoice.number ?? "INV"))).not.toHaveLength(0);

    // Archive the business: the module stays installed because the user chose it.
    await user.click(navButton("Business settings"));
    await user.click(await screen.findByRole("button", { name: "Archive" }));
    await screen.findByText("Acme Studio was archived.");
    await expectGroups(["Overview", "Books", "Business", "Insights", "Clubs", "Data"]);
    expect(await listBusinesses(t.repos)).toHaveLength(0);
  });
});
