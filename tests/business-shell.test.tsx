// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "./support/typed-mock";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../src/settings";
import type { Database, Repositories } from "../src/core";
import { CommandPalette } from "../src/shell/CommandPalette";
import { Sidebar } from "../src/shell/Sidebar";
import { notifyModulesChanged } from "../src/modules/use-installed-modules";

const BUSINESS_LABELS = [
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

const countActiveMock = vi.fn<() => Promise<number>>(async () => 0);
// A stored install choice for Business, as the core install API writes it; undefined = none.
let storedBusinessInstalled: boolean | undefined;
let includeBusinessesRepo = true;

function makeRepos(): Repositories {
  const stub: Record<string, unknown> = {
    ledger: { listAccounts: vi.fn(async () => []) },
    batch: vi.fn(async () => []),
    // No stored install choice: each module is derived from its data probe.
    bookSettings: {
      get: vi.fn(async (key: string) =>
        key === "modules.business.installed" ? storedBusinessInstalled : undefined,
      ),
    },
  };
  if (includeBusinessesRepo)
    stub.businesses = {
      countActive: countActiveMock,
      // The Business probe lists businesses; the mock count decides how many exist.
      listBusinesses: vi.fn(async (includeArchived: boolean) =>
        includeArchived
          ? Array.from({ length: await countActiveMock() }, (_, i) => ({ id: i + 1 }))
          : [],
      ),
    };
  return stub as unknown as Repositories;
}

const dbStub = {} as Database;
const openBookMock = mockTaking<[string]>()(async () => ({ db: dbStub, repos: makeRepos() }));
let persistedSettings: AppSettings;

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
vi.mock("../src/settings", () => ({
  DEFAULT_BACKUPS: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  loadSettings: async () => ({ ...persistedSettings, backups: { ...persistedSettings.backups } }),
  updateSettings: async (patch: Partial<AppSettings>) => ({ ...persistedSettings, ...patch }),
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async () => () => {},
    destroy: async () => {},
  }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: async () => "/home/test/.config/fin-app/",
  join: async (a: string, b: string) => `${a}/${b}`,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(async () => {}) }));
vi.mock("../src/pages/DashboardPage", () => ({
  DashboardPage: (props: {
    onOpenPage?: (id: "invoices", opts?: { invoiceId?: number }) => void;
  }) => (
    <section className="page">
      <h1>Dashboard</h1>
      <button type="button" onClick={() => props.onOpenPage?.("invoices", { invoiceId: 42 })}>
        Jump to invoice 42
      </button>
    </section>
  ),
}));
vi.mock("../src/modules/business/pages/InvoicesPage", () => ({
  InvoicesPage: (props: {
    focusInvoiceId?: number | null;
    onCloseTab?: () => void;
    onOpenPage: (
      id: "invoices",
      opts?: { invoiceId?: number; openInTab?: { key: string; label: string } },
    ) => void;
  }) =>
    props.onCloseTab !== undefined ? (
      <section className="page">
        <p data-testid="tab-invoice">{String(props.focusInvoiceId ?? "none")}</p>
        <button type="button" onClick={props.onCloseTab}>
          Back to invoices
        </button>
      </section>
    ) : (
      <section className="page">
        <h1>Invoices</h1>
        <p data-testid="focus-invoice">{String(props.focusInvoiceId ?? "none")}</p>
        <button
          type="button"
          onClick={() =>
            props.onOpenPage("invoices", {
              invoiceId: 7,
              openInTab: { key: "7", label: "Invoice INV-7" },
            })
          }
        >
          Open invoice 7
        </button>
      </section>
    ),
}));
vi.mock("../src/pages/SettingsPage", () => ({
  SettingsPage: (props: { onOpenPage?: (id: "business-settings") => void }) => (
    <section className="page">
      <h1>Settings</h1>
      <button type="button" onClick={() => props.onOpenPage?.("business-settings")}>
        Open Business settings
      </button>
    </section>
  ),
}));
vi.mock("../src/modules/business/pages/BusinessSettingsPage", () => ({
  BusinessSettingsPage: (props: { onBusinessesChanged?: () => void }) => (
    <section className="page">
      <h1>Business settings</h1>
      <button type="button" onClick={() => props.onBusinessesChanged?.()}>
        Simulate business change
      </button>
    </section>
  ),
}));

import App from "../src/App";

function sidebarProps(extra: { installedModuleIds?: ReadonlySet<string> } = {}) {
  return {
    activePageId: null,
    collapsed: false,
    bookMode: "local" as const,
    onSelectPage: vi.fn(),
    onToggleCollapsed: vi.fn(),
    onOpenSearch: vi.fn(),
    ...extra,
  };
}

function businessButtons(): string[] {
  const nav = screen.getByRole("navigation", { name: "Main" });
  return BUSINESS_LABELS.filter((l) => within(nav).queryByRole("button", { name: l }) !== null);
}

describe("Business sidebar group (component level)", () => {
  afterEach(cleanup);

  it("omits the Business group by default and when no module is active", () => {
    const { rerender } = render(<Sidebar {...sidebarProps()} />);
    expect(screen.queryByRole("group", { name: "Business" })).toBeNull();
    expect(businessButtons()).toEqual([]);
    rerender(<Sidebar {...sidebarProps({ installedModuleIds: new Set() })} />);
    expect(businessButtons()).toEqual([]);
  });

  it("shows the Business pages when the business module is active", () => {
    render(<Sidebar {...sidebarProps({ installedModuleIds: new Set(["business"]) })} />);
    const group = screen.getByRole("group", { name: "Business" });
    expect(
      within(group)
        .getAllByRole("button")
        .filter((b) => !b.classList.contains("nav-group__toggle"))
        .map((b) => b.textContent),
    ).toEqual(BUSINESS_LABELS);
  });
});

describe("Business command palette entries", () => {
  afterEach(cleanup);

  async function openPalette(installedModuleIds?: ReadonlySet<string>) {
    render(
      <CommandPalette
        open
        repos={makeRepos()}
        onClose={() => {}}
        onSelectPage={() => {}}
        onOpenRegister={() => {}}
        {...(installedModuleIds === undefined ? {} : { installedModuleIds })}
      />,
    );
    await screen.findByRole("option", { name: /Dashboard/ });
    return screen.getAllByRole("option").map((o) => o.textContent ?? "");
  }

  it("omits Business pages by default and when no module is active", async () => {
    for (const flag of [undefined, new Set<string>()]) {
      const options = await openPalette(flag);
      for (const label of BUSINESS_LABELS) {
        expect(options.some((o) => o.includes(label))).toBe(false);
      }
      cleanup();
    }
  });

  it("lists the Business pages when the business module is active", async () => {
    const options = await openPalette(new Set(["business"]));
    for (const label of BUSINESS_LABELS) {
      expect(options.some((o) => o.includes(label))).toBe(true);
    }
  });
});

describe("App Business group detection", () => {
  beforeEach(() => {
    persistedSettings = {
      bookPath: "/tmp/fin-app/fin-app.db",
      bookMode: "local",
      lastSharedPath: null,
      defaultYear: null,
      backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
    };
    includeBusinessesRepo = true;
    storedBusinessInstalled = undefined;
    countActiveMock.mockReset();
    countActiveMock.mockResolvedValue(0);
  });
  afterEach(cleanup);

  it("hides the Business group with zero businesses", async () => {
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await waitFor(() => expect(countActiveMock).toHaveBeenCalled());
    expect(businessButtons()).toEqual([]);
  });

  it("hides the Business group (no error UI) when repos.businesses is missing", async () => {
    includeBusinessesRepo = false;
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    expect(businessButtons()).toEqual([]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("fails closed when the count rejects", async () => {
    countActiveMock.mockRejectedValue(new Error("db gone"));
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await waitFor(() => expect(countActiveMock).toHaveBeenCalled());
    expect(businessButtons()).toEqual([]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows every sidebar item and palette entry with one active business", async () => {
    countActiveMock.mockResolvedValue(1);
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await waitFor(() => expect(businessButtons()).toEqual(BUSINESS_LABELS));

    await user.click(screen.getByRole("button", { name: "Search pages and accounts" }));
    const dialog = await screen.findByRole("dialog");
    const options = (await within(dialog).findAllByRole("option")).map((o) => o.textContent ?? "");
    for (const label of BUSINESS_LABELS) {
      expect(options.some((o) => o.includes(label))).toBe(true);
    }
  });

  it("re-checks when Business settings reports that businesses changed, and leaves the page once the module is gone", async () => {
    countActiveMock.mockResolvedValue(1);
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await waitFor(() => expect(businessButtons()).toEqual(BUSINESS_LABELS));

    await user.click(
      within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", {
        name: "Business settings",
      }),
    );
    await screen.findByRole("heading", { level: 1, name: "Business settings" });
    const before = countActiveMock.mock.calls.length;
    countActiveMock.mockResolvedValue(0);
    await user.click(await screen.findByRole("button", { name: "Simulate business change" }));
    await waitFor(() => expect(countActiveMock.mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(businessButtons()).toEqual([]));
    // The page of a module that is no longer installed gives way to the Dashboard.
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
  });

  it("opens no Business page while the module is not installed", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("button", { name: "Open Business settings" }));
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    expect(screen.queryByRole("heading", { level: 1, name: "Business settings" })).toBeNull();
  });

  it("opens an invoice from the list in its own closable tab, keeping the list", async () => {
    countActiveMock.mockResolvedValue(1);
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await waitFor(() => expect(businessButtons()).toEqual(BUSINESS_LABELS));
    await user.click(
      within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", {
        name: "Invoices",
      }),
    );
    await user.click(await screen.findByRole("button", { name: "Open invoice 7" }));

    const strip = screen.getByRole("tablist", { name: "Open pages" });
    const tab = within(strip).getByRole("tab", { name: /Invoice INV-7/ });
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("tab-invoice").textContent).toBe("7");
    // The pinned Invoices list is still mounted, only hidden.
    expect(screen.getByTestId("focus-invoice").textContent).toBe("none");

    // Opening the same invoice again selects the existing tab.
    await user.click(within(strip).getAllByRole("tab")[0]);
    await user.click(screen.getByRole("button", { name: "Open invoice 7" }));
    expect(within(strip).getAllByRole("tab", { name: /Invoice INV-7/ })).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "Back to invoices" }));
    await waitFor(() =>
      expect(within(strip).queryByRole("tab", { name: /Invoice INV-7/ })).toBeNull(),
    );
    expect(screen.getByRole("heading", { level: 1, name: "Invoices" })).toBeTruthy();
  });

  it("closes an open Business page tab when the module stops being installed", async () => {
    countActiveMock.mockResolvedValue(1);
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await waitFor(() => expect(businessButtons()).toEqual(BUSINESS_LABELS));
    await user.click(
      within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", {
        name: "Invoices",
      }),
    );
    await user.click(await screen.findByRole("button", { name: "Open invoice 7" }));
    const strip = screen.getByRole("tablist", { name: "Open pages" });
    expect(within(strip).getByRole("tab", { name: /Invoice INV-7/ })).toBeTruthy();

    // Remove Business (stored choice false) and tell the shell to re-check.
    storedBusinessInstalled = false;
    notifyModulesChanged();

    await waitFor(() => expect(screen.queryByRole("tab", { name: /Invoice INV-7/ })).toBeNull());
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    expect(screen.queryByTestId("tab-invoice")).toBeNull();
  });

  it("clears the focused invoice when a page is opened from the sidebar", async () => {
    countActiveMock.mockResolvedValue(1);
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await waitFor(() => expect(businessButtons()).toEqual(BUSINESS_LABELS));

    await user.click(screen.getByRole("button", { name: "Jump to invoice 42" }));
    expect((await screen.findByTestId("focus-invoice")).textContent).toBe("42");

    await user.click(screen.getByRole("button", { name: "Dashboard" }));
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await user.click(
      within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", {
        name: "Invoices",
      }),
    );
    await waitFor(() => expect(screen.getByTestId("focus-invoice").textContent).toBe("none"));
  });

  it.each(["Estimates", "Time Log", "Business Reports"])(
    "opens the %s page with its h1",
    async (label) => {
      countActiveMock.mockResolvedValue(1);
      const user = userEvent.setup();
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Dashboard" });
      await waitFor(() => expect(businessButtons()).toEqual(BUSINESS_LABELS));
      await user.click(
        within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", {
          name: label,
        }),
      );
      expect(await screen.findByRole("heading", { level: 1, name: label })).toBeTruthy();
    },
  );

  it("ignores a stale earlier response that resolves after a newer one (B4)", async () => {
    countActiveMock.mockResolvedValue(1);
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await waitFor(() => expect(businessButtons()).toEqual(BUSINESS_LABELS));
    await user.click(
      within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", {
        name: "Business settings",
      }),
    );
    await screen.findByRole("heading", { level: 1, name: "Business settings" });

    let resolveFirst: (n: number) => void = () => {};
    countActiveMock.mockImplementationOnce(
      () => new Promise<number>((resolve) => (resolveFirst = resolve)),
    );
    await user.click(await screen.findByRole("button", { name: "Simulate business change" }));
    countActiveMock.mockResolvedValue(0);
    await user.click(await screen.findByRole("button", { name: "Simulate business change" }));
    await waitFor(() => expect(businessButtons()).toEqual([]));

    resolveFirst(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(businessButtons()).toEqual([]);
  });
});
