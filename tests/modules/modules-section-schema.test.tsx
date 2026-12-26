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
import { renderHook } from "@testing-library/react";
import { createRepositories, installModule, moduleInstalledKey } from "../../src/core";
import { ModulesSection } from "../../src/pages/settings/ModulesSection";
import { BUILT_IN_MODULES } from "../../src/modules/built-in";
import { notifyModulesChanged, useInstalledModules } from "../../src/modules/use-installed-modules";
import { MODULE_BOOK_READ_ONLY_MESSAGE, openTestDb, type TestDb } from "../support/test-db";

// Invented data only; the book is a temporary in-memory database. Task 02's component tests cover
// the legacy-book install and Remove confirm; these cover new-style books.
let t: TestDb;
beforeEach(() => {
  vi.mocked(notifyModulesChanged).mockClear();
  t = openTestDb({ newBook: true });
});
afterEach(() => {
  cleanup();
  t.close();
});

function row(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-module="${id}"]`);
  if (el === null) throw new Error(`no row for ${id}`);
  return el;
}

async function tableExists(name: string): Promise<boolean> {
  const rows = await t.db.select("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [
    name,
  ]);
  return rows.length > 0;
}

describe("Modules screen on a new book", () => {
  it("shows every module not installed, then Install creates the schema and flips the row", async () => {
    const user = userEvent.setup();
    render(<ModulesSection repos={t.repos} />);
    await waitFor(() => expect(document.querySelectorAll("[data-module]")).toHaveLength(3));
    for (const id of ["business", "investments", "data-brokers"]) {
      expect(within(row(id)).getByRole("status").textContent).toBe("Not installed");
    }
    expect(await tableExists("lots")).toBe(false);

    await user.click(within(row("investments")).getByRole("button", { name: "Install" }));
    await screen.findByText("Investments installed.");
    expect(await tableExists("lots")).toBe(true);
    expect(await t.repos.moduleSchema.version("investments")).toBe(1);
    await waitFor(() =>
      expect(within(row("investments")).getByRole("status").textContent).toBe("Installed"),
    );
    expect(within(row("business")).getByRole("status").textContent).toBe("Not installed");
    expect(await tableExists("customers")).toBe(false);
  });

  it("shows the read-only message and keeps the row not installed when the schema step rejects", async () => {
    // A real read-only handle; the screen's own read-only flag stays off, so Install is enabled
    // and the attempt reaches applyModuleSchema, which rejects.
    t.close();
    t = openTestDb({ newBook: true, readOnly: true });
    const message = MODULE_BOOK_READ_ONLY_MESSAGE;
    const repos = t.repos;
    const user = userEvent.setup();
    render(<ModulesSection repos={repos} />);
    await waitFor(() => expect(document.querySelectorAll("[data-module]")).toHaveLength(3));
    await user.click(within(row("business")).getByRole("button", { name: "Install" }));
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(within(row("business")).getByRole("status").textContent).toBe("Not installed");
    expect(await t.repos.bookSettings.get(moduleInstalledKey("business"))).toBeUndefined();
    expect(notifyModulesChanged).not.toHaveBeenCalled();
    expect(await tableExists("customers")).toBe(false);
  });

  it("Remove asks first, hides the module and keeps its tables and rows", async () => {
    await installModule(t.repos, "data-brokers");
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
    await waitFor(() =>
      expect(within(row("data-brokers")).getByRole("status").textContent).toBe("Installed"),
    );
    await user.click(within(row("data-brokers")).getByRole("button", { name: "Remove" }));
    expect(screen.getByText(/Nothing is deleted; install it again/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await screen.findByText("Privacy (data brokers) removed.");
    await waitFor(() =>
      expect(within(row("data-brokers")).getByRole("status").textContent).toBe("Not installed"),
    );
    expect(await tableExists("privacy_searches")).toBe(true);
    expect(await t.repos.privacyMembers.list()).toHaveLength(1);
    expect(await t.repos.moduleSchema.version("data-brokers")).toBe(2);
  });
});

describe("useInstalledModules schema gate", () => {
  it("excludes a module whose schema is missing even with a stored flag and a data row", async () => {
    await t.db.execute("INSERT INTO businesses (name) VALUES ('Sample Studio')");
    await t.repos.bookSettings.set(moduleInstalledKey("business"), true);
    expect(await tableExists("customers")).toBe(false);

    const { result } = renderHook(() => useInstalledModules(t.repos, BUILT_IN_MODULES));
    // Wait for the first check to settle: modules without an install block are always included.
    await waitFor(() => expect(result.current.installedIds.size).toBeGreaterThan(0));
    expect(result.current.installedIds.has("business")).toBe(false);

    await installModule(t.repos, "business");
    result.current.refresh();
    await waitFor(() => expect(result.current.installedIds.has("business")).toBe(true));
  });
});

describe("B4 read-only book with a module behind its latest schema", () => {
  const status = (investmentsApplied: number | null) => async () => [
    { moduleId: "business", applied: null, latest: 1 },
    { moduleId: "investments", applied: investmentsApplied, latest: 2 },
    { moduleId: "data-brokers", applied: null, latest: 1 },
  ];

  it("hides the module and shows the update note on a read-only book", async () => {
    await installModule(t.repos, "investments");
    const repos = createRepositories({ ...t.db, moduleSchemaStatus: status(1) });
    const { result } = renderHook(() => useInstalledModules(repos, BUILT_IN_MODULES, true));
    await waitFor(() => expect(result.current.needsUpdateIds.has("investments")).toBe(true));
    expect(result.current.installedIds.has("investments")).toBe(false);

    render(<ModulesSection repos={repos} readOnly />);
    await waitFor(() =>
      expect(within(row("investments")).getByRole("status").textContent).toBe("Needs an update"),
    );
    expect(
      within(row("investments")).getByText(
        "Needs an update — open this book with write access to update Investments.",
      ),
    ).toBeTruthy();
    expect(
      (within(row("investments")).getByRole("button", { name: "Install" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("leaves a writable book unaffected (Rust migrates it on open)", async () => {
    await installModule(t.repos, "investments");
    const repos = createRepositories({ ...t.db, moduleSchemaStatus: status(1) });
    render(<ModulesSection repos={repos} />);
    await waitFor(() =>
      expect(within(row("investments")).getByRole("status").textContent).toBe("Installed"),
    );
    expect(screen.queryByText(/Needs an update/)).toBeNull();
  });

  it("does not read a missing module_schema (applied null everywhere) as behind", async () => {
    await installModule(t.repos, "investments");
    const repos = createRepositories({ ...t.db, moduleSchemaStatus: status(null) });
    const { result } = renderHook(() => useInstalledModules(repos, BUILT_IN_MODULES, true));
    await waitFor(() => expect(result.current.installedIds.has("investments")).toBe(true));
    expect(result.current.needsUpdateIds.size).toBe(0);
  });

  it("repos.moduleSchema.status reports the adapter's status, or null without one", async () => {
    const repos = createRepositories({ ...t.db, moduleSchemaStatus: status(1) });
    expect(await repos.moduleSchema.status("investments")).toEqual({
      moduleId: "investments",
      applied: 1,
      latest: 2,
    });
    expect(await repos.moduleSchema.status("no-such-module")).toBeNull();
    const bare = { ...t.db };
    delete bare.moduleSchemaStatus;
    expect(await createRepositories(bare).moduleSchema.status("investments")).toBeNull();
  });
});
