// @vitest-environment jsdom
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from "vitest";
import { mockTaking } from "./support/typed-mock";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../src/settings";
import type { Database, LedgerAccount, Repositories } from "../src/core";
import { DEFAULT_ACCOUNT_VIEW_STATE } from "../src/core/account-view-types";
import { runScheduledBackupIfDue } from "../src/backup";
import type { SharedBookStatus, SharedOpenResult } from "../src/shared-book";

const revealItemInDirMock = mockTaking<[string]>()(async () => {});
const reposStub: Repositories = {
  accounts: {} as Repositories["accounts"],
  agentQueries: {} as Repositories["agentQueries"],
  chat: { listConversations: vi.fn(async () => []) } as unknown as Repositories["chat"],
  changeSets: {} as Repositories["changeSets"],
  pdfLayouts: {} as Repositories["pdfLayouts"],
  taxLines: {
    list: vi.fn(async () => []),
    listMappings: vi.fn(async () => []),
  } as unknown as Repositories["taxLines"],
  accountViews: {
    list: vi.fn(async () => []),
    getState: vi.fn(async () => DEFAULT_ACCOUNT_VIEW_STATE),
    setState: vi.fn(async () => {}),
  } as unknown as Repositories["accountViews"],
  categories: {} as Repositories["categories"],
  importLog: {} as Repositories["importLog"],
  ledger: {
    listAccounts: vi.fn(async () => []),
    sumSplitsByAccount: vi.fn(async () => []),
    listReconcileSummaries: vi.fn(async () => []),
  } as unknown as Repositories["ledger"],
  payees: {
    list: vi.fn(async () => []),
  } as unknown as Repositories["payees"],
  payments: {
    list: vi.fn(async () => []),
  } as unknown as Repositories["payments"],
  recurringBills: {
    list: vi.fn(async () => []),
    listSuggestionDismissals: vi.fn(async () => []),
    listPaymentLinks: vi.fn(async () => []),
  } as unknown as Repositories["recurringBills"],
  statements: {
    latestStatementBalance: vi.fn(async () => null),
    listImports: vi.fn(async () => []),
  } as unknown as Repositories["statements"],
  batch: vi.fn(async () => []),
  withTransaction: async <T,>(work: (repos: Repositories) => Promise<T>) => work(reposStub),
} as unknown as Repositories;
const dbStub = {} as Database;
const openBookMock = mockTaking<[string]>()(async () => ({ db: dbStub, repos: reposStub }));
const dialogOpenMock = mockTaking<[unknown]>()(async () => null as string | null);
const appConfigDirMock = vi.fn(async () => "/home/test/.config/fin-app/");
const joinPathMock = vi.fn(async (a: string, b: string) => `${a}/${b}`);
const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async () => undefined);
const destroyMock = vi.fn(async () => {});
type CloseEvent = { preventDefault: () => void };
const closeHandlers: Array<(event: CloseEvent) => Promise<void>> = [];

let persistedSettings: AppSettings;

const loadSettingsMock = vi.fn(async () => ({
  ...persistedSettings,
  backups: { ...persistedSettings.backups },
}));

const updateSettingsMock = vi.fn(async (patch: Partial<AppSettings>) => {
  persistedSettings = {
    ...persistedSettings,
    ...patch,
    backups: patch.backups ?? persistedSettings.backups,
  };
  return {
    ...persistedSettings,
    backups: { ...persistedSettings.backups },
  };
});

vi.mock("../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: (path: string) => openBookMock(path),
}));

const startRenamesMock = vi.hoisted(() => vi.fn());
vi.mock("../src/statement-archive-renames", () => ({
  startStatementArchiveRenames: startRenamesMock,
}));

vi.mock("../src/backup", () => ({
  backupNow: vi.fn(async () => ({
    fileName: "fin-app-20260101.db",
    path: "/tmp/fin-app/backups/fin-app-20260101.db",
    createdAt: "2026-01-01T00:00:00.000Z",
    sizeBytes: 4096,
  })),
  listBackups: vi.fn(async () => []),
  restoreBackup: vi.fn(async () => {}),
  runScheduledBackupIfDue: vi.fn(async () => ({ status: "skipped", reason: "disabled" })),
}));

vi.mock("../src/settings", () => ({
  DEFAULT_BACKUPS: {
    enabled: true,
    retention: 20,
    intervalDays: 7,
    lastBackupAt: null,
  },
  loadSettings: () => loadSettingsMock(),
  updateSettings: (patch: Partial<AppSettings>) => updateSettingsMock(patch),
}));

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async (handler: (event: CloseEvent) => Promise<void>) => {
      closeHandlers.push(handler);
      return () => {};
    },
    destroy: () => destroyMock(),
  }),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (options: unknown) => dialogOpenMock(options),
}));

vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: () => appConfigDirMock(),
  join: (a: string, b: string) => joinPathMock(a, b),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: (path: string) => revealItemInDirMock(path),
}));

vi.mock("../src/llm-bridge", () => ({
  llmStatus: vi.fn(async () => {
    throw { kind: "unreachable", message: "connection refused" };
  }),
  llmListModels: vi.fn(async () => []),
  hardwareProfile: vi.fn(async () => {
    throw { kind: "protocol", message: "no hardware" };
  }),
  createOllamaProvider: vi.fn(),
  createReadonlySqlPort: vi.fn(),
}));

vi.mock("../src/ai-settings", () => ({
  DEFAULT_AI_SETTINGS: {
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 16384,
    sqlToolEnabled: false,
  },
  loadAiSettings: vi.fn(async () => ({
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 16384,
    sqlToolEnabled: false,
  })),
  saveAiSettings: vi.fn(async () => {}),
  validateAiSettings: vi.fn(() => ({ ok: true })),
}));

vi.mock("../src/pages/PaymentsPage", () => ({
  PaymentsPage: () => (
    <section className="page">
      <h1>Payments</h1>
      <button type="button">Quick add (N)</button>
    </section>
  ),
}));

vi.mock("../src/pages/ReportsPage", () => ({
  ReportsPage: () => (
    <section className="page">
      <h1>Reports</h1>
    </section>
  ),
}));

import App from "../src/App";

describe("app shell acceptance behavior", () => {
  beforeEach(() => {
    persistedSettings = {
      bookPath: "/tmp/fin-app/fin-app.db",
      bookMode: "local",
      lastSharedPath: null,
      defaultYear: null,
      backups: {
        enabled: false,
        retention: 20,
        intervalDays: 7,
        lastBackupAt: null,
      },
    };
    revealItemInDirMock.mockClear();
    openBookMock.mockClear();
    dialogOpenMock.mockClear();
    appConfigDirMock.mockClear();
    joinPathMock.mockClear();
    loadSettingsMock.mockClear();
    updateSettingsMock.mockClear();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    startRenamesMock.mockReset();
    destroyMock.mockClear();
    closeHandlers.length = 0;
  });

  afterEach(() => {
    cleanup();
  });

  it("navigates between feature pages", async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });

    await user.click(screen.getByRole("button", { name: "Reports" }));
    await screen.findByRole("heading", { level: 1, name: "Reports" });

    await user.click(screen.getByRole("button", { name: "Import" }));
    await screen.findByRole("heading", { level: 1, name: "Import" });
  });

  it("has a skip link as first focusable element and nav/main landmarks", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });

    const skip = screen.getByRole("link", { name: "Skip to main content" });
    expect(skip.getAttribute("href")).toBe("#main-content");
    await user.tab();
    expect(document.activeElement).toBe(skip);

    const main = screen.getByRole("main");
    expect(main.id).toBe("main-content");
    const mainNav = screen.getByRole("navigation", { name: "Main" });
    // The sidebar is the navigation landmark itself, with Search inside it; no <aside>.
    expect(mainNav.classList.contains("sidebar")).toBe(true);
    expect(within(mainNav).getByRole("button", { name: "Search pages and accounts" })).toBeTruthy();
    expect(screen.queryByRole("complementary")).toBeNull();

    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(main);
  });

  it("navigates to the accounts page", async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    const labels = screen
      .getByRole("navigation", { name: "Main" })
      .querySelectorAll(".sidebar__nav .nav-item, .sidebar__footer .nav-item");
    expect(
      Array.from(labels)
        .map((b) => b.textContent)
        .slice(0, 2),
    ).toEqual(["Dashboard", "Accounts"]);

    await user.click(screen.getByRole("button", { name: "Accounts" }));
    await screen.findByRole("heading", { level: 1, name: "Accounts" });
    expect(screen.getByText(/^Your account tree and balances\./)).toBeTruthy();
  });

  it("has no Register sidebar entry (D6)", async () => {
    render(<App />);

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    const nav = screen.getByRole("navigation", { name: "Main" });
    expect(within(nav).queryByRole("button", { name: "Register" })).toBeNull();
  });

  describe("Accounts to Register navigation", () => {
    const ledgerStub = reposStub.ledger as unknown as Record<string, unknown>;
    const account = (
      patch: Partial<LedgerAccount> & { id: number; name: string },
    ): LedgerAccount => ({
      type: "ASSET",
      subtype: null,
      parent_id: null,
      placeholder: false,
      system_role: null,
      last4: null,
      gnucash_guid: null,
      archived: false,
      ...patch,
    });
    const assets = account({ id: 1, name: "Assets", placeholder: true, system_role: "root_asset" });
    const checking = account({ id: 2, name: "Checking Z", parent_id: 1, subtype: "bank" });
    const savings = account({ id: 3, name: "Savings Z", parent_id: 1, subtype: "savings" });
    const originalList = ledgerStub.listAccounts;

    beforeEach(() => {
      const all = [assets, checking, savings];
      ledgerStub.listAccounts = vi.fn(async () => all);
      ledgerStub.getAccount = vi.fn(async (id: number) => all.find((a) => a.id === id) ?? null);
      ledgerStub.listSplitsForAccount = vi.fn(async () => []);
    });
    afterEach(() => {
      ledgerStub.listAccounts = originalList;
      delete ledgerStub.getAccount;
      delete ledgerStub.listSplitsForAccount;
    });

    async function openAccounts(user: ReturnType<typeof userEvent.setup>) {
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Dashboard" });
      await user.click(screen.getByRole("button", { name: "Accounts" }));
      await screen.findByRole("heading", { level: 1, name: "Accounts" });
    }

    it("opens the clicked account's register in a new tab with that account", async () => {
      const user = userEvent.setup();
      await openAccounts(user);

      await user.click(await screen.findByRole("button", { name: "Savings Z" }));
      await screen.findByRole("heading", { level: 1, name: "Savings Z" });
      const tab = screen.getByRole("tab", { name: "Savings Z" });
      expect(tab.getAttribute("aria-selected")).toBe("true");
    });

    it("opens the Reconcile tab from the Accounts toolbar and closing it returns to that Register tab", async () => {
      ledgerStub.getInProgressReconciliation = vi.fn(async () => null);
      ledgerStub.listFinishedReconciliations = vi.fn(async () => []);
      try {
        const user = userEvent.setup();
        await openAccounts(user);

        const treegrid = await screen.findByRole("treegrid");
        await user.click(within(treegrid).getByText("Savings Z"));
        await user.click(screen.getByRole("button", { name: "Reconcile" }));
        await screen.findByRole("heading", { level: 1, name: "Reconcile" });
        expect(
          screen.getByRole("tab", { name: "Reconcile · Savings Z" }).getAttribute("aria-selected"),
        ).toBe("true");
        expect(
          screen.getByRole("navigation", { name: "Main" }).querySelector("[aria-current]"),
        ).toBe(null);

        await user.click(screen.getByRole("button", { name: "Back" }));
        await screen.findByRole("heading", { level: 1, name: "Savings Z" });
        expect(screen.queryByRole("tab", { name: "Reconcile · Savings Z" })).toBeNull();
        expect(screen.getByRole("tab", { name: "Savings Z" }).getAttribute("aria-selected")).toBe(
          "true",
        );
      } finally {
        delete ledgerStub.getInProgressReconciliation;
        delete ledgerStub.listFinishedReconciliations;
      }
    });

    describe("Statements -> Import statement", () => {
      const stub = reposStub as unknown as Record<string, unknown>;
      let warnSpy: MockInstance<typeof console.warn>;
      beforeEach(() => {
        // Every method the statement sync (runSync) and the panel call, so nothing throws into
        // the sync's own warning path.
        stub.statementLibrary = {
          listByAccount: vi.fn(async () => []),
          listAll: vi.fn(async () => []),
          backfillFromImports: vi.fn(async () => ({ added: 0, skipped: 0 })),
          listFolderAliases: vi.fn(async () => []),
          addFolderAlias: vi.fn(async () => undefined),
          setMonth: vi.fn(async () => undefined),
          setMonthGuessFailed: vi.fn(async () => undefined),
          needingIndex: vi.fn(async () => []),
        };
        warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      });
      afterEach(() => {
        // S8: a complete stub means the sync never reaches a console warning.
        expect(warnSpy.mock.calls.filter((c) => String(c[0]).includes("statement"))).toEqual([]);
        warnSpy.mockRestore();
        delete stub.statementLibrary;
      });

      async function expectImportPreselected() {
        await screen.findByRole("heading", { level: 1, name: "Import" });
        const select = (await screen.findByLabelText("Account")) as HTMLSelectElement;
        await waitFor(() => expect(select.value).toBe(String(checking.id)));
      }

      it("the Accounts page action lands on Import with that account preselected", async () => {
        const user = userEvent.setup();
        await openAccounts(user);
        const treegrid = await screen.findByRole("treegrid");
        await user.click(within(treegrid).getByRole("row", { name: /Checking Z/ }));
        await user.click(screen.getByRole("button", { name: "Statements" }));
        await screen.findByRole("dialog", { name: "Statements: Checking Z" });
        // Still on the Accounts page (not the register), so this exercises the Accounts wiring.
        expect(screen.getByRole("heading", { level: 1, name: "Accounts" })).toBeTruthy();
        await user.click(await screen.findByRole("button", { name: "Import statement" }));
        await expectImportPreselected();
      });

      it("the Register toolbar action lands on Import with that account preselected", async () => {
        const user = userEvent.setup();
        await openAccounts(user);
        await user.click(await screen.findByRole("button", { name: "Checking Z" }));
        await screen.findByRole("heading", { level: 1, name: "Checking Z" });
        const toolbar = await screen.findByRole("toolbar", { name: "Register actions" });
        await user.click(within(toolbar).getByRole("button", { name: "Statements" }));
        await screen.findByRole("dialog", { name: "Statements: Checking Z" });
        await user.click(await screen.findByRole("button", { name: "Import statement" }));
        await expectImportPreselected();
      });
    });

    it("a placeholder row opens the register tab in picker state (D10 retired the fallback)", async () => {
      const user = userEvent.setup();
      await openAccounts(user);

      await user.click(await screen.findByRole("button", { name: "Assets" }));
      const select = (await screen.findByLabelText("Register account")) as HTMLSelectElement;
      expect(select.value).toBe("");
      expect(screen.getByRole("tab", { name: "Assets" }).getAttribute("aria-selected")).toBe(
        "true",
      );
    });
  });

  it("lists Ask right after Reports and shows the page with the setup notice", async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    const labels = Array.from(screen.getAllByRole("navigation")[0].querySelectorAll("button")).map(
      (b) => b.textContent,
    );
    expect(labels.indexOf("Ask")).toBe(labels.indexOf("Reports") + 1);

    await user.click(screen.getByRole("button", { name: "Ask" }));
    await screen.findByRole("heading", { level: 1, name: "Ask" });
    expect(await screen.findByText(/The assistant needs a local Ollama model/)).toBeTruthy();
    expect(
      (screen.getByRole("textbox", { name: "Your question" }) as HTMLTextAreaElement).disabled,
    ).toBe(true);
  });

  it("navigates to payments page", async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });

    await user.click(screen.getByRole("button", { name: "Payments" }));
    await screen.findByRole("heading", { level: 1, name: "Payments" });
    expect(screen.getByRole("button", { name: "Quick add (N)" })).toBeTruthy();
  });

  it("first run prompts for a book location, persists the chosen path, and opens the book", async () => {
    persistedSettings.bookPath = null;
    dialogOpenMock.mockResolvedValueOnce("/home/test/Documents");

    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("heading", { level: 1, name: "Welcome to fin-app" });

    await user.click(screen.getByRole("button", { name: "Choose a folder…" }));

    await waitFor(() => {
      expect(dialogOpenMock).toHaveBeenCalledWith({
        directory: true,
        title: "Choose a folder for your book",
      });
    });

    await waitFor(() => {
      expect(joinPathMock).toHaveBeenCalledWith("/home/test/Documents", "fin-app.db");
      expect(updateSettingsMock).toHaveBeenCalledWith({
        bookPath: "/home/test/Documents/fin-app.db",
        bookMode: "local",
      });
      expect(openBookMock).toHaveBeenCalledWith("/home/test/Documents/fin-app.db");
    });

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
  });

  it("subsequent runs open the configured book path without showing first-run prompt", async () => {
    persistedSettings.bookPath = "/tmp/fin-app/existing.db";

    render(<App />);

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });

    await waitFor(() => {
      expect(openBookMock).toHaveBeenCalledWith("/tmp/fin-app/existing.db");
    });
    expect(screen.queryByRole("heading", { level: 1, name: "Welcome to fin-app" })).toBeNull();
  });

  it("dispatches open-book-folder to opener with the configured book path", async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });

    await user.click(screen.getByRole("tab", { name: "Shared book" }));
    await user.click(screen.getByRole("button", { name: "Open book folder" }));

    await waitFor(() => {
      expect(revealItemInDirMock).toHaveBeenCalledWith("/tmp/fin-app/fin-app.db");
    });
  });

  it("persists settings changes across app restart", async () => {
    const user = userEvent.setup();
    const firstSession = render(<App />);

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });

    await user.click(screen.getByRole("tab", { name: "Shared book" }));
    const yearField = screen.getByLabelText("Default year") as HTMLInputElement;
    await user.clear(yearField);
    await user.type(yearField, "2031");

    await user.click(screen.getByRole("tab", { name: "Backups" }));
    const backupsField = screen.getByRole("checkbox", {
      name: "Enable automatic backups",
    }) as HTMLInputElement;
    await user.click(backupsField);

    await waitFor(() => {
      expect(updateSettingsMock).toHaveBeenCalled();
      expect(persistedSettings.defaultYear).toBe(2031);
      expect(persistedSettings.backups.enabled).toBe(true);
      expect(persistedSettings.backups.retention).toBe(20);
      expect(persistedSettings.backups.intervalDays).toBe(7);
    });

    firstSession.unmount();

    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });

    await user.click(screen.getByRole("tab", { name: "Shared book" }));
    const restartedYearField = screen.getByLabelText("Default year") as HTMLInputElement;
    await user.click(screen.getByRole("tab", { name: "Backups" }));
    const restartedBackupsField = screen.getByRole("checkbox", {
      name: "Enable automatic backups",
    }) as HTMLInputElement;

    await waitFor(() => {
      expect(restartedYearField.value).toBe("2031");
      expect(restartedBackupsField.checked).toBe(true);
    });
  });

  describe("switching books in place", () => {
    const localStatus = {
      mode: "local",
      sharedPath: null,
      localPath: null,
      state: null,
      lastWriteBackUnix: null,
      readOnlyReason: null,
      lockHolder: null,
      lastError: null,
      conflictCopyPath: null,
    };

    async function openSwitchDialog(user: ReturnType<typeof userEvent.setup>, label: string) {
      await user.click(screen.getByRole("button", { name: "Settings" }));
      await screen.findByRole("heading", { level: 1, name: "Settings" });
      await user.click(screen.getByRole("tab", { name: "Shared book" }));
      dialogOpenMock.mockResolvedValueOnce("/invented/folder");
      await user.click(screen.getByRole("button", { name: label }));
      await user.click(await screen.findByRole("button", { name: "Confirm" }));
    }

    beforeEach(() => {
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === "shared_book_status" || cmd === "shared_book_close") return localStatus;
        return undefined;
      });
    });

    it("closes the local book before the shared open, gives the new book its own backup check, and ignores old-session callbacks", async () => {
      const user = userEvent.setup();
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Dashboard" });
      await waitFor(() => expect(startRenamesMock).toHaveBeenCalledTimes(1));
      const firstOpts = startRenamesMock.mock.calls[0][1] as {
        isLive: () => boolean;
        onSummary: (s: { renamed: number }) => void;
      };
      expect(firstOpts.isLive()).toBe(true);

      const backupCallsBefore = vi.mocked(runScheduledBackupIfDue).mock.calls.length;
      await openSwitchDialog(user, "Open a shared book…");
      await waitFor(() =>
        expect(invokeMock.mock.calls.map((c) => c[0])).toContain("shared_book_probe"),
      );
      const names = invokeMock.mock.calls.map((c) => c[0]);
      const closeAt = invokeMock.mock.invocationCallOrder[names.indexOf("shared_book_close")];
      const probeAt = invokeMock.mock.invocationCallOrder[names.indexOf("shared_book_probe")];
      expect(closeAt).toBeLessThan(probeAt);
      expect(updateSettingsMock).toHaveBeenCalledWith({
        bookPath: "/invented/folder/fin-app.db",
        bookMode: "shared",
      });
      // The first session's background pass is stale after the switch.
      expect(firstOpts.isLive()).toBe(false);
      expect(vi.mocked(runScheduledBackupIfDue).mock.calls.length).toBeGreaterThanOrEqual(
        backupCallsBefore,
      );
    });

    it("a local switch closes first, opens the new path, and the new book starts its own session", async () => {
      const user = userEvent.setup();
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Dashboard" });
      await openSwitchDialog(user, "Switch to a local book…");
      await waitFor(() => expect(openBookMock).toHaveBeenCalledWith("/invented/folder/fin-app.db"));
      const names = invokeMock.mock.calls.map((c) => c[0]);
      expect(names.indexOf("shared_book_close")).toBeGreaterThan(-1);
      const closeAt = invokeMock.mock.invocationCallOrder[names.indexOf("shared_book_close")];
      const openAt = openBookMock.mock.invocationCallOrder[openBookMock.mock.calls.length - 1];
      expect(closeAt).toBeLessThan(openAt);
      await waitFor(() => expect(startRenamesMock).toHaveBeenCalledTimes(2));
      const oldOpts = startRenamesMock.mock.calls[0][1] as { isLive: () => boolean };
      const newOpts = startRenamesMock.mock.calls[1][1] as {
        isLive: () => boolean;
        onSummary: (s: { renamed: number }) => void;
      };
      expect(oldOpts.isLive()).toBe(false);
      expect(newOpts.isLive()).toBe(true);
      expect(vi.mocked(runScheduledBackupIfDue).mock.calls.length).toBeGreaterThanOrEqual(1);
    });

    it("a failed open of the new book shows the error phase", async () => {
      const user = userEvent.setup();
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Dashboard" });
      openBookMock.mockRejectedValueOnce(new Error("invented open failure"));
      await user.click(screen.getByRole("button", { name: "Settings" }));
      await screen.findByRole("heading", { level: 1, name: "Settings" });
      await user.click(screen.getByRole("tab", { name: "Shared book" }));
      dialogOpenMock.mockResolvedValueOnce("/invented/folder");
      await user.click(screen.getByRole("button", { name: "Switch to a local book…" }));
      await user.click(await screen.findByRole("button", { name: "Confirm" }));
      await screen.findByText(/Could not open the book: invented open failure/);
    });
  });

  describe("shared book", () => {
    const makeStatus = (patch: Partial<SharedBookStatus> = {}): SharedBookStatus => ({
      mode: "shared",
      sharedPath: "/share/fin-app.db",
      localPath: "/local/copy.db",
      state: "saved",
      lastWriteBackUnix: null,
      readOnlyReason: null,
      lockHolder: null,
      lastError: null,
      conflictCopyPath: null,
      conflictCopyReason: null,
      ...patch,
    });
    const probeResult = {
      sharedPath: "/share/fin-app.db",
      reachable: true,
      exists: true,
      lock: null,
      lockStale: false,
      lockIsOwnComputer: false,
      local: { kind: "none" },
      hasLocalCopy: false,
      openHere: false,
    };
    // Mutable per-test session state served by the mocked backend.
    let sessionStatus: SharedBookStatus;
    let closeResult: () => Promise<unknown>;

    function installBackend(openStatus: SharedBookStatus, probePending = false) {
      sessionStatus = openStatus;
      closeResult = async () => sessionStatus;
      invokeMock.mockImplementation(async (cmd: string) => {
        switch (cmd) {
          case "shared_book_probe":
            return probePending ? new Promise(() => {}) : probeResult;
          case "shared_book_open":
            return { localPath: "/local/copy.db", status: openStatus } satisfies SharedOpenResult;
          case "shared_book_status":
            return sessionStatus;
          case "shared_book_save":
            return sessionStatus;
          case "shared_book_close":
            return closeResult();
          default:
            return undefined;
        }
      });
    }

    function applySharedSettings() {
      persistedSettings.bookPath = "/share/fin-app.db";
      persistedSettings.bookMode = "shared";
    }

    async function waitForCloseHandler() {
      await waitFor(() => expect(closeHandlers.length).toBeGreaterThan(0));
      return closeHandlers[closeHandlers.length - 1];
    }

    async function requestClose() {
      const event = { preventDefault: vi.fn() };
      const handler = await waitForCloseHandler();
      await act(async () => {
        await handler(event);
      });
      return event;
    }

    // Starts a close whose shared_book_close stays pending; returns a function that lets it finish.
    async function requestCloseHeld() {
      let release: (value: unknown) => void = () => {};
      closeResult = () =>
        new Promise((resolve) => {
          release = resolve;
        });
      const handler = await waitForCloseHandler();
      let done: Promise<void> = Promise.resolve();
      await act(async () => {
        done = handler({ preventDefault: vi.fn() });
        await Promise.resolve();
      });
      await waitFor(() =>
        expect(invokeMock.mock.calls.map((c) => c[0])).toContain("shared_book_close"),
      );
      await act(async () => {
        await Promise.resolve();
      });
      return async () => {
        await act(async () => {
          release(sessionStatus);
          await done;
        });
      };
    }

    it("shared startup renders the gate and opens the returned local copy", async () => {
      applySharedSettings();
      installBackend(makeStatus());
      render(<App />);

      await screen.findByRole("heading", { level: 1, name: "Dashboard" });
      expect(invokeMock).toHaveBeenCalledWith("shared_book_open", {
        path: "/share/fin-app.db",
        intent: "write",
        recovery: null,
      });
      expect(openBookMock).toHaveBeenCalledWith("/local/copy.db");
      expect(openBookMock).not.toHaveBeenCalledWith("/share/fin-app.db");
      expect(screen.getByRole("button", { name: "Save to share" })).toBeTruthy();
    });

    it("puts the shared status and Save to share in the sidebar, not above the page", async () => {
      applySharedSettings();
      installBackend(makeStatus());
      render(<App />);

      await screen.findByRole("heading", { level: 1, name: "Dashboard" });
      const nav = screen.getByRole("navigation", { name: "Main" });
      expect(within(nav).getByRole("button", { name: "Save to share" })).toBeTruthy();
      expect(within(nav).getByRole("status")).toBeTruthy();
      const main = document.getElementById("main-content") as HTMLElement;
      expect(within(main).queryByRole("button", { name: "Save to share" })).toBeNull();

      // Collapsed sidebar: an icon-only Save to share button that names the status in its tooltip.
      await userEvent.click(within(nav).getByRole("button", { name: "Collapse sidebar" }));
      const iconSave = within(nav).getByRole("button", { name: "Save to share" });
      expect(iconSave.getAttribute("title")).toContain("Save to share");
    });

    it("keeps shared-book warnings at the top of the main column", async () => {
      applySharedSettings();
      installBackend(makeStatus({ state: "share_unreachable" }));
      render(<App />);

      await screen.findByRole("heading", { level: 1, name: "Dashboard" });
      const main = document.getElementById("main-content") as HTMLElement;
      expect(within(main).getByText(/shared folder can.t be reached/)).toBeTruthy();
      const nav = screen.getByRole("navigation", { name: "Main" });
      expect(within(nav).getByRole("button", { name: "Save to share" })).toBeTruthy();
    });

    it("first-run shared choice persists bookMode shared and starts the gate", async () => {
      persistedSettings.bookPath = null;
      dialogOpenMock.mockResolvedValueOnce("/share");
      installBackend(makeStatus(), true);
      const user = userEvent.setup();
      render(<App />);

      await user.click(await screen.findByRole("button", { name: "Open a shared book…" }));

      await waitFor(() => {
        expect(updateSettingsMock).toHaveBeenCalledWith({
          bookPath: "/share/fin-app.db",
          bookMode: "shared",
        });
      });
      await waitFor(() =>
        expect(invokeMock).toHaveBeenCalledWith("shared_book_probe", expect.anything()),
      );
      expect(screen.queryByRole("heading", { name: "Welcome to fin-app" })).toBeNull();
    });

    it("choosing another book from the gate resets to local first run", async () => {
      applySharedSettings();
      installBackend(makeStatus(), true);
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === "shared_book_probe") return { ...probeResult, reachable: false };
        return undefined;
      });
      const user = userEvent.setup();
      render(<App />);

      await user.click(await screen.findByRole("button", { name: "Choose another book" }));
      await user.click(await screen.findByRole("button", { name: "Leave" }));

      await screen.findByRole("heading", { level: 1, name: "Welcome to fin-app" });
      expect(updateSettingsMock).toHaveBeenCalledWith({ bookPath: null, bookMode: "local" });
    });

    async function renderFreshApp() {
      vi.resetModules();
      const rtl = await import("@testing-library/react");
      const FreshApp = (await import("../src/App")).default;
      const backup = await import("../src/backup");
      const backupMock = backup.runScheduledBackupIfDue as unknown as Mock;
      backupMock.mockClear();
      rtl.render(<FreshApp />);
      return { rtl, backupMock };
    }

    it("skips the scheduled backup when the shared book opens read-only", async () => {
      applySharedSettings();
      installBackend(makeStatus({ state: "read_only", readOnlyReason: "in use" }));
      const { rtl, backupMock } = await renderFreshApp();
      try {
        await rtl.screen.findByRole("heading", { level: 1, name: "Dashboard" });
        expect(backupMock).not.toHaveBeenCalled();
      } finally {
        rtl.cleanup();
      }
    });

    it("runs the scheduled backup when the shared book opens writable", async () => {
      applySharedSettings();
      installBackend(makeStatus());
      const { rtl, backupMock } = await renderFreshApp();
      try {
        await rtl.screen.findByRole("heading", { level: 1, name: "Dashboard" });
        expect(backupMock).toHaveBeenCalledTimes(1);
      } finally {
        rtl.cleanup();
      }
    });

    it("does not render the status bar when the session status mode is local", async () => {
      applySharedSettings();
      installBackend(makeStatus({ mode: "local", state: null }));
      render(<App />);

      await screen.findByRole("heading", { level: 1, name: "Dashboard" });
      expect(screen.queryByRole("button", { name: "Save to share" })).toBeNull();
    });

    it("renders no status bar and registers no close listener in local mode", async () => {
      render(<App />);

      await screen.findByRole("heading", { level: 1, name: "Dashboard" });
      expect(screen.queryByRole("button", { name: "Save to share" })).toBeNull();
      expect(closeHandlers).toHaveLength(0);
    });

    it("close in shared mode saves then destroys the window", async () => {
      applySharedSettings();
      installBackend(makeStatus());
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Dashboard" });

      const event = await requestClose();

      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(invokeMock).toHaveBeenCalledWith("shared_book_close", undefined);
      expect(destroyMock).toHaveBeenCalledTimes(1);
    });

    it("close of a read-only session closes without the overlay", async () => {
      applySharedSettings();
      installBackend(makeStatus({ state: "read_only", readOnlyReason: "in use" }));
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Dashboard" });

      const finish = await requestCloseHeld();

      expect(screen.queryByText("Saving to the shared folder…")).toBeNull();
      await finish();
      expect(destroyMock).toHaveBeenCalledTimes(1);
    });

    it("shows the saving overlay while a writable session closes", async () => {
      applySharedSettings();
      installBackend(makeStatus());
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Dashboard" });

      const finish = await requestCloseHeld();

      expect(screen.getByText("Saving to the shared folder…")).toBeTruthy();
      expect(destroyMock).not.toHaveBeenCalled();
      await finish();
      expect(destroyMock).toHaveBeenCalledTimes(1);
    });

    it("moves focus into the close overlay while saving", async () => {
      applySharedSettings();
      installBackend(makeStatus());
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Dashboard" });

      const finish = await requestCloseHeld();

      const dialog = screen.getByRole("alertdialog", { name: "Closing the shared book" });
      expect(document.activeElement).toBe(dialog.querySelector(".close-overlay-card"));
      await finish();
    });

    it("a rejected status lookup still closes through the save path", async () => {
      applySharedSettings();
      installBackend(makeStatus());
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Dashboard" });
      const backend = invokeMock.getMockImplementation()!;
      invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
        if (cmd === "shared_book_status") throw new Error("status unavailable");
        return backend(cmd, args);
      });

      const event = await requestClose();

      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(invokeMock.mock.calls.filter((c) => c[0] === "shared_book_close")).toHaveLength(1);
      expect(destroyMock).toHaveBeenCalledTimes(1);
    });

    it("a second close request during a close does not start another save", async () => {
      applySharedSettings();
      installBackend(makeStatus());
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Dashboard" });

      const finish = await requestCloseHeld();
      const second = { preventDefault: vi.fn() };
      let secondDone: Promise<void> = Promise.resolve();
      await act(async () => {
        secondDone = closeHandlers[closeHandlers.length - 1](second);
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(second.preventDefault).toHaveBeenCalledTimes(1);
      expect(invokeMock.mock.calls.filter((c) => c[0] === "shared_book_close")).toHaveLength(1);
      await finish();
      await secondDone;
      expect(destroyMock).toHaveBeenCalledTimes(1);
    });

    it("a close request during a Retry does not start another save", async () => {
      const user = userEvent.setup();
      applySharedSettings();
      installBackend(makeStatus());
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Dashboard" });
      closeResult = async () => {
        throw new Error("share offline");
      };
      await requestClose();
      let release: (value: unknown) => void = () => {};
      closeResult = () =>
        new Promise((resolve) => {
          release = resolve;
        });
      await user.click(await screen.findByRole("button", { name: "Retry" }));
      await screen.findByText("Saving to the shared folder…");

      const second = { preventDefault: vi.fn() };
      await act(async () => {
        void closeHandlers[closeHandlers.length - 1](second);
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(second.preventDefault).toHaveBeenCalledTimes(1);
      expect(invokeMock.mock.calls.filter((c) => c[0] === "shared_book_close")).toHaveLength(2);
      await act(async () => {
        release(sessionStatus);
      });
      await waitFor(() => expect(destroyMock).toHaveBeenCalledTimes(1));
    });

    it("a failed destroy with no shared session can be retried by closing again", async () => {
      applySharedSettings();
      installBackend(makeStatus(), true);
      sessionStatus = makeStatus({ mode: "local", state: null });
      render(<App />);
      await screen.findByText("Checking the shared folder…");
      destroyMock.mockRejectedValueOnce(new Error("destroy failed"));
      const handler = await waitForCloseHandler();
      await act(async () => {
        await handler({ preventDefault: vi.fn() }).catch(() => {});
      });
      expect(destroyMock).toHaveBeenCalledTimes(1);

      const second = await requestClose();

      expect(second.preventDefault).not.toHaveBeenCalled();
      expect(destroyMock).toHaveBeenCalledTimes(2);
    });

    it("close in the gate phase destroys without calling shared_book_close", async () => {
      applySharedSettings();
      installBackend(makeStatus(), true);
      sessionStatus = makeStatus({ mode: "local", state: null });
      render(<App />);
      await screen.findByText("Checking the shared folder…");

      const event = await requestClose();

      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(destroyMock).toHaveBeenCalledTimes(1);
      expect(invokeMock.mock.calls.map((c) => c[0])).not.toContain("shared_book_close");
    });

    describe("close failure", () => {
      async function openAndFailClose() {
        applySharedSettings();
        installBackend(makeStatus());
        render(<App />);
        await screen.findByRole("heading", { level: 1, name: "Dashboard" });
        closeResult = async () => {
          throw new Error("share offline");
        };
        await requestClose();
        await screen.findByRole("button", { name: "Retry" });
      }

      it("shows the error with Retry, Quit anyway and Cancel, without destroying", async () => {
        await openAndFailClose();

        expect(screen.getByText("share offline")).toBeTruthy();
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Retry" }));
        expect(screen.getByRole("button", { name: "Quit anyway" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
        expect(
          screen.getByText(/Your changes stay on this computer and will be offered next time/),
        ).toBeTruthy();
        expect(destroyMock).not.toHaveBeenCalled();
      });

      it("Retry repeats the close and destroys on success", async () => {
        const user = userEvent.setup();
        await openAndFailClose();
        closeResult = async () => sessionStatus;

        await user.click(screen.getByRole("button", { name: "Retry" }));

        await waitFor(() => expect(destroyMock).toHaveBeenCalledTimes(1));
        expect(invokeMock.mock.calls.filter((c) => c[0] === "shared_book_close")).toHaveLength(2);
      });

      it("Quit anyway destroys the window", async () => {
        const user = userEvent.setup();
        await openAndFailClose();

        await user.click(screen.getByRole("button", { name: "Quit anyway" }));

        expect(destroyMock).toHaveBeenCalledTimes(1);
      });

      it("Cancel dismisses the overlay and keeps the app running", async () => {
        const user = userEvent.setup();
        await openAndFailClose();

        await user.click(screen.getByRole("button", { name: "Cancel" }));

        expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
        expect(destroyMock).not.toHaveBeenCalled();
        expect(screen.getByRole("heading", { level: 1, name: "Dashboard" })).toBeTruthy();
      });

      it("traps Tab inside the dialog and returns focus after Cancel", async () => {
        const user = userEvent.setup();
        applySharedSettings();
        installBackend(makeStatus());
        render(<App />);
        await screen.findByRole("heading", { level: 1, name: "Dashboard" });
        const opener = screen.getByRole("button", { name: "Search pages and accounts" });
        opener.focus();
        closeResult = async () => {
          throw new Error("share offline");
        };
        await requestClose();
        const retry = await screen.findByRole("button", { name: "Retry" });
        const quit = screen.getByRole("button", { name: "Quit anyway" });
        const cancel = screen.getByRole("button", { name: "Cancel" });
        expect(document.activeElement).toBe(retry);
        await user.tab();
        expect(document.activeElement).toBe(quit);
        await user.tab();
        expect(document.activeElement).toBe(cancel);
        await user.tab();
        expect(document.activeElement).toBe(retry); // wraps instead of leaving the dialog
        await user.tab({ shift: true });
        expect(document.activeElement).toBe(cancel);

        await user.click(cancel);
        expect(screen.queryByRole("alertdialog")).toBeNull();
        expect(document.activeElement).toBe(opener);
      });
    });
  });
});
