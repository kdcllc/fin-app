// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { mockTaking } from "../support/typed-mock";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../../src/settings";
import type { LedgerAccount, Repositories } from "../../src/core";

const account = (id: number, name: string): LedgerAccount => ({
  id,
  name,
  type: "ASSET",
  subtype: "bank",
  parent_id: null,
  placeholder: false,
  system_role: null,
  last4: null,
  gnucash_guid: null,
  archived: false,
});
const accountList = [account(2, "Checking Z"), account(3, "Savings Z")];
const reposStub = {
  ledger: {
    listAccounts: vi.fn(async () => accountList),
    sumSplitsByAccount: vi.fn(async () => []),
  },
} as unknown as Repositories;
const dbStub = { marker: "db" };
const openBookMock = mockTaking<[string]>()(async () => ({ db: dbStub, repos: reposStub }));
const checkForUpdateMock = vi.fn(
  async () => ({ status: "available", version: "9.9.9" }) as unknown,
);
const runBackupMock = vi.fn(async () => ({ status: "skipped", reason: "disabled" }) as unknown);
const pageProps: Record<string, Record<string, unknown>> = {};

let persistedSettings: AppSettings;
const loadSettingsMock = vi.fn(async () => ({ ...persistedSettings }));
const updateSettingsMock = vi.fn(async (patch: Partial<AppSettings>) => {
  persistedSettings = { ...persistedSettings, ...patch };
  return { ...persistedSettings };
});

vi.mock("../../src/book", () => ({ openBook: (p: string) => openBookMock(p) }));
vi.mock("../../src/backup", () => ({
  runScheduledBackupIfDue: () => runBackupMock(),
}));
vi.mock("../../src/updater", () => ({ checkForUpdate: () => checkForUpdateMock() }));
vi.mock("../../src/settings", () => ({
  loadSettings: () => loadSettingsMock(),
  updateSettings: (patch: Partial<AppSettings>) => updateSettingsMock(patch),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));

function stub(name: string, extra?: (props: Record<string, unknown>) => React.ReactNode) {
  return (props: Record<string, unknown>) => {
    pageProps[name] = props;
    return (
      <section>
        <h1>{name}</h1>
        {extra?.(props)}
      </section>
    );
  };
}

vi.mock("../../src/pages/DashboardPage", () => ({
  DashboardPage: stub("Dashboard", (p) => (
    <button type="button" onClick={() => (p.onOpenPage as (id: string) => void)("statements")}>
      Open old Statements page
    </button>
  )),
}));
vi.mock("../../src/pages/BillsGridPage", () => ({ BillsGridPage: stub("Bills Grid") }));
vi.mock("../../src/pages/PaymentsPage", () => ({ PaymentsPage: stub("Payments") }));
vi.mock("../../src/pages/ReportsPage", () => ({ ReportsPage: stub("Reports") }));
vi.mock("../../src/pages/ChatPage", () => ({ ChatPage: stub("Ask") }));
vi.mock("../../src/pages/EntityManagementPage", () => ({
  EntityManagementPage: stub("Manage Entities"),
}));
vi.mock("../../src/pages/HelpPage", () => ({ HelpPage: stub("Help") }));
vi.mock("../../src/pages/import-hub/ImportHubPage", () => ({
  ImportHubPage: stub("Import", (p) => (
    <>
      <button type="button" onClick={() => (p.onBusyChange as (b: boolean) => void)(true)}>
        Start import
      </button>
      <button type="button" onClick={() => (p.onReconcile as (id: number) => void)(3)}>
        Reconcile from statements
      </button>
    </>
  )),
}));
vi.mock("../../src/pages/SettingsPage", () => ({
  SettingsPage: stub("Settings", (p) => (
    <>
      <p>{`appBusy:${String(p.appBusy)}`}</p>
      <p>{`settingsTab:${(p.params as { settingsTab?: string } | null)?.settingsTab ?? "none"}`}</p>
      <button
        type="button"
        onClick={() =>
          void (p.onUpdate as (patch: Partial<AppSettings>) => Promise<void>)({
            ui: { theme: "dark", density: "compact" },
          })
        }
      >
        Go dark
      </button>
      <button
        type="button"
        onClick={() =>
          void (p.onUpdate as (patch: Partial<AppSettings>) => Promise<void>)({ defaultYear: 2030 })
        }
      >
        Set year
      </button>
    </>
  )),
}));
vi.mock("../../src/pages/AccountsPage", () => ({
  AccountsPage: stub("Accounts", (p) => (
    <>
      <button type="button" onClick={() => (p.onOpenRegister as (id: number) => void)(3)}>
        Open Savings
      </button>
      <button type="button" onClick={() => (p.onOpenRegister as (id: number) => void)(2)}>
        Open Checking
      </button>
      <button type="button" onClick={() => (p.onReconcile as (id: number) => void)(3)}>
        Reconcile Savings
      </button>
    </>
  )),
}));
vi.mock("../../src/pages/RegisterPage", () => ({
  RegisterPage: (props: Record<string, unknown>) => {
    pageProps[`Register:${String(props.initialAccountId)}`] = props;
    return (
      <section>
        <h1>{`Register ${String(props.initialAccountId)}`}</h1>
        <input aria-label={`Draft memo ${String(props.initialAccountId)}`} />
        <button type="button" onClick={() => (props.onDirtyChange as (d: boolean) => void)(true)}>
          {`Mark dirty ${String(props.initialAccountId)}`}
        </button>
        <button type="button" onClick={() => (props.onOpenRegister as (id: number) => void)(2)}>
          {`Jump from ${String(props.initialAccountId)}`}
        </button>
        <button type="button" onClick={() => (props.onReconcile as (id: number) => void)(3)}>
          {`Reconcile ${String(props.initialAccountId)}`}
        </button>
      </section>
    );
  },
}));
vi.mock("../../src/pages/ReconcilePage", () => ({
  ReconcilePage: (props: Record<string, unknown>) => {
    pageProps[`Reconcile:${String(props.accountId)}`] = props;
    return (
      <section>
        <h1>{`Reconcile page ${String(props.accountId)}`}</h1>
        <button type="button" onClick={() => (props.onClose as (id: number) => void)(3)}>
          Finish
        </button>
        <button type="button" onClick={() => (props.onDirtyChange as (d: boolean) => void)(true)}>
          {`Mark reconcile dirty ${String(props.accountId)}`}
        </button>
      </section>
    );
  },
}));

import App from "../../src/App";
import { Sidebar } from "../../src/shell/Sidebar";

function baseSettings(): AppSettings {
  return {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
}

async function ready() {
  render(<App />);
  await screen.findByRole("heading", { level: 1, name: "Dashboard" });
}

/** App keeps session guards (backup, update check) in module state, so those tests load a fresh module graph. */
async function freshApp() {
  vi.resetModules();
  const rtl = await import("@testing-library/react");
  const Fresh = (await import("../../src/App")).default;
  return { rtl, Fresh };
}

const nav = () => screen.getByRole("navigation", { name: "Main" });

beforeEach(() => {
  persistedSettings = baseSettings();
  for (const k of Object.keys(pageProps)) delete pageProps[k];
  openBookMock.mockClear();
  loadSettingsMock.mockClear();
  updateSettingsMock.mockClear();
  runBackupMock.mockReset();
  runBackupMock.mockResolvedValue({ status: "skipped", reason: "disabled" });
  checkForUpdateMock.mockReset();
  checkForUpdateMock.mockResolvedValue({ status: "available", version: "9.9.9" });
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-density");
});

afterEach(() => {
  cleanup();
});

describe("sidebar", () => {
  it("lists the pages in Overview, Books, Insights, Data groups with Settings last", async () => {
    await ready();
    const groups = within(nav())
      .getAllByRole("group")
      .map((g) => ({
        name: g.getAttribute("aria-label"),
        items: within(g)
          .getAllByRole("button")
          .filter((b) => !b.classList.contains("nav-group__toggle"))
          .map((b) => b.textContent),
      }));
    // The Bills module may or may not be active yet; Bills Grid is listed either way.
    const bills = groups.find((g) => g.name === "Bills & insurance");
    expect(bills?.items[0]).toBe("Bills Grid");
    expect(groups.filter((g) => g !== bills).slice(0, 4)).toEqual([
      { name: "Overview", items: ["Dashboard"] },
      { name: "Books", items: ["Accounts", "Payments", "Search"] },
      { name: "Insights", items: ["Reports", "Ask", "Proposals"] },
      { name: "Data", items: ["Import", "Export", "Manage Entities"] },
    ]);
    const all = within(nav())
      .getAllByRole("button")
      .filter((b) => !b.classList.contains("nav-group__toggle"))
      .map((b) => b.textContent);
    expect(all.slice(-2)).toEqual(["Help", "Settings"]);
  });

  it("opens the Import page for an old Statements page id", async () => {
    const user = userEvent.setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Open old Statements page" }));
    await screen.findByRole("heading", { level: 1, name: "Import" });
    expect(pageProps["Import"].repos).toBe(reposStub);
    expect(pageProps["Import"].db).toBe(dbStub);
    expect(screen.getByRole("button", { name: "Import" }).getAttribute("aria-current")).toBe(
      "page",
    );
    expect(screen.queryByRole("heading", { level: 1, name: "Statements" })).toBeNull();
  });

  it("opens the Help page from the sidebar", async () => {
    const user = userEvent.setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Help" }));
    await screen.findByRole("heading", { level: 1, name: "Help" });
  });

  it("keeps Help above Settings in the collapsed sidebar", async () => {
    const user = userEvent.setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    const all = within(nav())
      .getAllByRole("button")
      .filter((b) => !b.classList.contains("nav-group__toggle"))
      .map((b) => b.getAttribute("aria-label"));
    expect(all.slice(-2)).toEqual(["Help", "Settings"]);
  });

  it("marks only the active page with aria-current and moves it on selection", async () => {
    const user = userEvent.setup();
    await ready();
    expect(screen.getByRole("button", { name: "Dashboard" }).getAttribute("aria-current")).toBe(
      "page",
    );
    await user.click(screen.getByRole("button", { name: "Reports" }));
    await screen.findByRole("heading", { level: 1, name: "Reports" });
    const current = nav().querySelectorAll("[aria-current]");
    expect(current).toHaveLength(1);
    expect(current[0].textContent).toBe("Reports");
  });

  it("collapses to icons with tooltips and expands again for the session", async () => {
    const user = userEvent.setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    const accounts = within(nav()).getByRole("button", { name: "Accounts" });
    expect(accounts.getAttribute("title")).toBe("Accounts");
    expect(accounts.textContent).toBe("");
    await user.click(screen.getByRole("button", { name: "Expand sidebar" }));
    expect(within(nav()).getByRole("button", { name: "Accounts" }).textContent).toBe("Accounts");
  });

  it("wraps the active panel in the main landmark", async () => {
    await ready();
    const main = screen.getByRole("main");
    expect(main.contains(screen.getByRole("heading", { level: 1, name: "Dashboard" }))).toBe(true);
    expect(main.contains(screen.getByRole("tablist", { name: "Open pages" }))).toBe(true);
  });

  it("brand block shows the app name and book mode but is not a heading", async () => {
    await ready();
    expect(screen.getByText("fin-app")).toBeTruthy();
    expect(screen.getByText("Local book")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "fin-app" })).toBeNull();
  });
});

describe("Sidebar book mode", () => {
  it("shows the shared-book indicator for bookMode shared", () => {
    render(
      <Sidebar
        activePageId="dashboard"
        collapsed={false}
        bookMode="shared"
        onSelectPage={() => {}}
        onToggleCollapsed={() => {}}
        onOpenSearch={() => {}}
      />,
    );
    expect(screen.getByText("Shared book")).toBeTruthy();
  });

  it("shows the app icon beside the brand text, and hides it when collapsed", () => {
    const props = {
      activePageId: "dashboard" as const,
      bookMode: "shared" as const,
      onSelectPage: () => {},
      onToggleCollapsed: () => {},
      onOpenSearch: () => {},
    };
    const { container, rerender } = render(<Sidebar {...props} collapsed={false} />);
    const logo = container.querySelector(".brand img");
    expect(logo?.getAttribute("src")).toBe("/app-icon.svg");
    expect(logo?.getAttribute("alt")).toBe("");
    expect(logo?.closest(".brand__identity")?.textContent).toContain("Shared book");

    rerender(<Sidebar {...props} collapsed={true} />);
    expect(container.querySelector(".brand img")).toBeNull();
  });
});

describe("tab strip", () => {
  async function openAccounts(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: "Accounts" }));
    await screen.findByRole("heading", { level: 1, name: "Accounts" });
  }

  it("shows the pinned page tab, which changes with the sidebar and cannot be closed", async () => {
    const user = userEvent.setup();
    await ready();
    expect(screen.getByRole("tab", { name: "Dashboard" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Payments" }));
    expect(screen.getByRole("tab", { name: "Payments" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(screen.queryByRole("tab", { name: "Dashboard" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close Payments" })).toBeNull();
  });

  it("opening an account adds a named register tab and opening it again de-duplicates", async () => {
    const user = userEvent.setup();
    await ready();
    await openAccounts(user);
    await user.click(screen.getByRole("button", { name: "Open Savings" }));
    await screen.findByRole("heading", { level: 1, name: "Register 3" });
    expect(await screen.findByRole("tab", { name: "Savings Z" })).toBeTruthy();

    await user.click(screen.getByRole("tab", { name: "Accounts" }));
    await user.click(screen.getByRole("button", { name: "Open Savings" }));
    expect(screen.getAllByRole("tab", { name: "Savings Z" })).toHaveLength(1);
    expect(screen.getAllByRole("tab")).toHaveLength(2);
  });

  it("keeps inactive register tabs mounted but hidden and passes the register props", async () => {
    const user = userEvent.setup();
    await ready();
    await openAccounts(user);
    await user.click(screen.getByRole("button", { name: "Open Savings" }));
    await screen.findByRole("heading", { level: 1, name: "Register 3" });
    const memo = screen.getByLabelText("Draft memo 3") as HTMLInputElement;
    await user.type(memo, "kept");
    await user.click(screen.getByRole("tab", { name: "Accounts" }));

    const hiddenPanel = screen
      .getByRole("heading", { hidden: true, name: "Register 3" })
      .closest('[role="tabpanel"]');
    expect(hiddenPanel?.hasAttribute("hidden")).toBe(true);
    expect(screen.queryByRole("heading", { name: "Register 3" })).toBeNull();
    const props = pageProps["Register:3"];
    expect(props.initialAccountId).toBe(3);
    expect(typeof props.onReconcile).toBe("function");
    expect(typeof props.onOpenRegister).toBe("function");
    expect(props.repos).toBe(reposStub);

    await user.click(screen.getByRole("tab", { name: "Savings Z" }));
    const again = screen.getByLabelText("Draft memo 3") as HTMLInputElement;
    expect(again).toBe(memo);
    expect(again.value).toBe("kept");
  });

  it("gives the pinned tab the page icon and register tabs an account-type icon, names unchanged", async () => {
    const user = userEvent.setup();
    await ready();
    const pinned = screen.getByRole("tab", { name: "Dashboard" });
    const pinnedIcon = pinned.querySelector(".ui-tab__icon");
    expect(pinnedIcon?.getAttribute("aria-hidden")).toBe("true");
    expect(pinnedIcon?.querySelector("svg")?.getAttribute("class")).toContain("layout-dashboard");

    await openAccounts(user);
    await user.click(screen.getByRole("button", { name: "Open Savings" }));
    const register = await screen.findByRole("tab", { name: "Savings Z" });
    const registerIcon = register.querySelector(".ui-tab__icon");
    expect(registerIcon?.getAttribute("aria-hidden")).toBe("true");
    await waitFor(() =>
      expect(
        screen
          .getByRole("tab", { name: "Savings Z" })
          .querySelector(".ui-tab__icon svg")
          ?.getAttribute("class"),
      ).toContain("landmark"),
    );
  });

  it("gives reconcile tabs an icon without changing the tab name", async () => {
    const user = userEvent.setup();
    await ready();
    await openAccounts(user);
    await user.click(screen.getByRole("button", { name: "Reconcile Savings" }));
    const tab = await screen.findByRole("tab", { name: "Reconcile · Savings Z" });
    const icon = tab.querySelector(".ui-tab__icon");
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
    expect(icon?.querySelector("svg")?.getAttribute("class")).toContain("check-check");
  });

  it("closing a tab with its close button activates the tab to its left", async () => {
    const user = userEvent.setup();
    await ready();
    await openAccounts(user);
    await user.click(screen.getByRole("button", { name: "Open Savings" }));
    await user.click(screen.getByRole("tab", { name: "Accounts" }));
    await user.click(screen.getByRole("button", { name: "Open Checking" }));
    await screen.findByRole("heading", { level: 1, name: "Register 2" });

    await user.click(await screen.findByRole("button", { name: "Close Checking Z" }));
    expect(screen.queryByRole("tab", { name: "Checking Z" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Savings Z" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    await user.click(screen.getByRole("button", { name: "Close Savings Z" }));
    expect(screen.getByRole("tab", { name: "Accounts" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("the Delete key closes the selected closable tab", async () => {
    const user = userEvent.setup();
    await ready();
    await openAccounts(user);
    await user.click(screen.getByRole("button", { name: "Open Savings" }));
    const tab = await screen.findByRole("tab", { name: "Savings Z" });
    tab.focus();
    await user.keyboard("{Delete}");
    expect(screen.queryByRole("tab", { name: "Savings Z" })).toBeNull();
  });

  describe("closing a register tab with unsaved changes", () => {
    async function openDirtySavings(user: ReturnType<typeof userEvent.setup>) {
      await ready();
      await openAccounts(user);
      await user.click(screen.getByRole("button", { name: "Open Savings" }));
      await screen.findByRole("heading", { level: 1, name: "Register 3" });
      await user.click(screen.getByRole("button", { name: "Mark dirty 3" }));
    }

    it("asks before closing with the x button; Cancel keeps the tab, Discard closes it", async () => {
      const user = userEvent.setup();
      await openDirtySavings(user);
      await user.click(screen.getByRole("button", { name: "Close Savings Z" }));
      const dialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
      expect(within(dialog).getByText(/Savings Z register has unsaved changes/)).toBeTruthy();
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.getByRole("tab", { name: "Savings Z" })).toBeTruthy();

      await user.click(screen.getByRole("button", { name: "Close Savings Z" }));
      await user.click(
        within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard" }),
      );
      expect(screen.queryByRole("tab", { name: "Savings Z" })).toBeNull();
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("Ctrl+W on the dirty tab shows the same dialog, and Ctrl+W is ignored while it is open", async () => {
      const user = userEvent.setup();
      await openDirtySavings(user);
      fireEvent.keyDown(window, { key: "w", ctrlKey: true });
      const dialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
      expect(screen.getByRole("tab", { name: "Savings Z" })).toBeTruthy();
      fireEvent.keyDown(window, { key: "w", ctrlKey: true });
      expect(screen.getByRole("tab", { name: "Savings Z" })).toBeTruthy();
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      await user.click(within(dialog).getByRole("button", { name: "Discard" }));
      expect(screen.queryByRole("tab", { name: "Savings Z" })).toBeNull();
    });

    it("the Delete key on a dirty tab asks first", async () => {
      const user = userEvent.setup();
      await openDirtySavings(user);
      screen.getByRole("tab", { name: "Savings Z" }).focus();
      await user.keyboard("{Delete}");
      expect(await screen.findByRole("dialog", { name: "Discard unsaved changes?" })).toBeTruthy();
      expect(screen.getByRole("tab", { name: "Savings Z" })).toBeTruthy();
    });

    it("a clean register tab closes at once with no dialog", async () => {
      const user = userEvent.setup();
      await ready();
      await openAccounts(user);
      await user.click(screen.getByRole("button", { name: "Open Savings" }));
      await screen.findByRole("heading", { level: 1, name: "Register 3" });
      await user.click(screen.getByRole("button", { name: "Close Savings Z" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByRole("tab", { name: "Savings Z" })).toBeNull();
    });
  });

  describe("closing a Reconcile tab with unapplied edits", () => {
    async function openReconcile(user: ReturnType<typeof userEvent.setup>) {
      await ready();
      await openAccounts(user);
      await user.click(screen.getByRole("button", { name: "Reconcile Savings" }));
      await screen.findByRole("heading", { level: 1, name: "Reconcile page 3" });
    }

    it("asks first with the reconciliation message; Cancel keeps the tab, Discard closes it", async () => {
      const user = userEvent.setup();
      await openReconcile(user);
      await user.click(screen.getByRole("button", { name: "Mark reconcile dirty 3" }));
      await user.click(screen.getByRole("button", { name: "Close Reconcile · Savings Z" }));
      const dialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
      expect(within(dialog).getByText(/Savings Z reconciliation has unsaved changes/)).toBeTruthy();
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      expect(screen.getByRole("tab", { name: "Reconcile · Savings Z" })).toBeTruthy();
      await user.click(screen.getByRole("button", { name: "Close Reconcile · Savings Z" }));
      await user.click(
        within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard" }),
      );
      expect(screen.queryByRole("tab", { name: "Reconcile · Savings Z" })).toBeNull();
    });

    it("a clean Reconcile tab closes at once", async () => {
      const user = userEvent.setup();
      await openReconcile(user);
      await user.click(screen.getByRole("button", { name: "Close Reconcile · Savings Z" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByRole("tab", { name: "Reconcile · Savings Z" })).toBeNull();
    });

    it("Save and close (the page's own onClose) never opens the dialog", async () => {
      const user = userEvent.setup();
      await openReconcile(user);
      await user.click(screen.getByRole("button", { name: "Mark reconcile dirty 3" }));
      await user.click(screen.getByRole("button", { name: "Finish" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByRole("tab", { name: "Reconcile · Savings Z" })).toBeNull();
    });
  });

  it("Ctrl+Tab cycles forward, Ctrl+Shift+Tab backward, and both wrap", async () => {
    const user = userEvent.setup();
    await ready();
    await openAccounts(user);
    await user.click(screen.getByRole("button", { name: "Open Savings" }));
    await user.click(screen.getByRole("tab", { name: "Accounts" }));
    await user.click(screen.getByRole("button", { name: "Open Checking" }));
    await screen.findByRole("tab", { name: "Checking Z" });
    const selected = () =>
      screen.getAllByRole("tab").find((t) => t.getAttribute("aria-selected") === "true")
        ?.textContent;
    expect(selected()).toBe("Checking Z");
    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
    expect(selected()).toBe("Accounts");
    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true, shiftKey: true });
    expect(selected()).toBe("Checking Z");
    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true, shiftKey: true });
    expect(selected()).toBe("Savings Z");
  });

  it("the palette opens an account register tab, and Ctrl+Tab cycles only once", async () => {
    const user = userEvent.setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Search pages and accounts" }));
    await user.click(await screen.findByRole("option", { name: "Savings Z" }));
    await screen.findByRole("tab", { name: "Savings Z" });
    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
    expect(screen.getByRole("tab", { name: "Dashboard" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("Jump from one register opens the counterpart account's register tab", async () => {
    const user = userEvent.setup();
    await ready();
    await openAccounts(user);
    await user.click(screen.getByRole("button", { name: "Open Savings" }));
    await user.click(await screen.findByRole("button", { name: "Jump from 3" }));
    await screen.findByRole("heading", { level: 1, name: "Register 2" });
    expect(screen.getByRole("tab", { name: "Checking Z" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("reconcile opens a labelled tab from Accounts, Register and Import, de-duplicated", async () => {
    const user = userEvent.setup();
    await ready();
    await openAccounts(user);
    await user.click(screen.getByRole("button", { name: "Reconcile Savings" }));
    await screen.findByRole("heading", { level: 1, name: "Reconcile page 3" });
    expect(await screen.findByRole("tab", { name: "Reconcile · Savings Z" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Import" }));
    await user.click(screen.getByRole("button", { name: "Reconcile from statements" }));
    await screen.findByRole("heading", { level: 1, name: "Reconcile page 3" });
    expect(screen.getAllByRole("tab", { name: "Reconcile · Savings Z" })).toHaveLength(1);
    expect(pageProps["Reconcile:3"].repos).toBe(reposStub);

    await user.click(screen.getByRole("button", { name: "Accounts" }));
    await user.click(screen.getByRole("button", { name: "Open Savings" }));
    await user.click(await screen.findByRole("button", { name: "Reconcile 3" }));
    expect(screen.getAllByRole("tab", { name: "Reconcile · Savings Z" })).toHaveLength(1);
  });

  it("closing the reconcile page closes its tab and focuses or opens the register tab", async () => {
    const user = userEvent.setup();
    await ready();
    await openAccounts(user);
    await user.click(screen.getByRole("button", { name: "Reconcile Savings" }));
    await user.click(await screen.findByRole("button", { name: "Finish" }));

    await screen.findByRole("heading", { level: 1, name: "Register 3" });
    expect(screen.queryByRole("tab", { name: "Reconcile · Savings Z" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Savings Z" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("selecting a sidebar item from a register tab returns to the pinned page", async () => {
    const user = userEvent.setup();
    await ready();
    await openAccounts(user);
    await user.click(screen.getByRole("button", { name: "Open Savings" }));
    await screen.findByRole("heading", { level: 1, name: "Register 3" });
    await user.click(screen.getByRole("button", { name: "Reports" }));
    await screen.findByRole("heading", { level: 1, name: "Reports" });
    expect(screen.getByRole("tab", { name: "Reports" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Savings Z" })).toBeTruthy();
  });
});

describe("theme", () => {
  it("applies nothing before settings load and the stored theme and density after", async () => {
    persistedSettings.ui = { theme: "dark", density: "compact" };
    let release: () => void = () => {};
    loadSettingsMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ ...persistedSettings });
        }),
    );
    render(<App />);
    expect(screen.getAllByText("Opening your book…")).toHaveLength(2);
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(document.documentElement.hasAttribute("data-density")).toBe(false);
    release();
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(document.documentElement.getAttribute("data-density")).toBe("compact");
  });

  it("defaults to system theme and comfortable density when settings have no ui", async () => {
    await ready();
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(document.documentElement.hasAttribute("data-density")).toBe(false);
  });

  it("re-applies preferences when an Appearance update changes ui", async () => {
    const user = userEvent.setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("button", { name: "Go dark" }));
    await waitFor(() => expect(document.documentElement.getAttribute("data-theme")).toBe("dark"));
    expect(document.documentElement.getAttribute("data-density")).toBe("compact");
  });

  it("does not touch the attributes when an update leaves ui unchanged", async () => {
    const user = userEvent.setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Settings" }));
    document.documentElement.setAttribute("data-theme", "light");
    await user.click(await screen.findByRole("button", { name: "Set year" }));
    await waitFor(() => expect(updateSettingsMock).toHaveBeenCalledWith({ defaultYear: 2030 }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });
});

describe("shell phases, banners and busy state", () => {
  it("shows the loading phase before settings resolve", async () => {
    loadSettingsMock.mockImplementationOnce(() => new Promise(() => {}));
    render(<App />);
    expect(screen.getByRole("status").textContent).toBe("Opening your book…");
    const visible = screen
      .getAllByText("Opening your book…")
      .find((el) => el.getAttribute("aria-hidden") === "true");
    expect(visible).toBeTruthy();
    expect(visible?.className).not.toContain("visually-hidden");
    expect(screen.queryByRole("navigation", { name: "Main" })).toBeNull();
  });

  it("shows the error phase when the book cannot be opened", async () => {
    openBookMock.mockRejectedValueOnce(new Error("disk gone"));
    render(<App />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not open the book: disk gone");
  });

  it("starts at the shared-gate phase for a shared book", async () => {
    persistedSettings.bookMode = "shared";
    persistedSettings.bookPath = "/share/fin-app.db";
    render(<App />);
    expect(await screen.findByText("Checking the shared folder…")).toBeTruthy();
  });

  it("passes appBusy from a page's busy report down to Settings", async () => {
    const user = userEvent.setup();
    await ready();
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByText("appBusy:false")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Import" }));
    await user.click(await screen.findByRole("button", { name: "Start import" }));
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByText("appBusy:true")).toBeTruthy();
  });

  it("passes the loaded settings and repos to the pinned pages", async () => {
    persistedSettings.defaultYear = 2031;
    await ready();
    expect(pageProps["Dashboard"].repos).toBe(reposStub);
    expect(pageProps["Dashboard"].initialYear).toBe(2031);
    expect(openBookMock).toHaveBeenCalledWith("/tmp/fin-app/fin-app.db");
  });

  it("shows the backup-failure alert with Dismiss", async () => {
    const user = userEvent.setup();
    runBackupMock.mockResolvedValue({ status: "failed", error: "no space" });
    checkForUpdateMock.mockResolvedValue({ status: "none" });
    const { rtl, Fresh } = await freshApp();
    rtl.render(<Fresh />);
    try {
      expect(await rtl.screen.findByRole("alert")).toBeTruthy();
      expect(rtl.screen.getByText("Automatic backup failed: no space")).toBeTruthy();
      await user.click(rtl.screen.getByRole("button", { name: "Dismiss" }));
      expect(rtl.screen.queryByText(/Automatic backup failed/)).toBeNull();
    } finally {
      rtl.cleanup();
    }
  });

  it("shows the update banner, Go to Settings opens Settings and Dismiss hides it", async () => {
    const user = userEvent.setup();
    const { rtl, Fresh } = await freshApp();
    rtl.render(<Fresh />);
    try {
      expect(await rtl.screen.findByText("9.9.9")).toBeTruthy();
      expect(rtl.screen.getByText(/is available\. Open Settings → Updates/)).toBeTruthy();
      await user.click(rtl.screen.getByRole("button", { name: "Go to Settings" }));
      await rtl.screen.findByRole("heading", { level: 1, name: "Settings" });
      expect(rtl.screen.getByText("settingsTab:updates")).toBeTruthy();
      await user.click(rtl.screen.getByRole("button", { name: "Dismiss" }));
      expect(rtl.screen.queryByText("9.9.9")).toBeNull();
    } finally {
      rtl.cleanup();
    }
  });

  it("Go to Settings asks for Updates, and the sidebar asks for no tab", async () => {
    const user = userEvent.setup();
    const { rtl, Fresh } = await freshApp();
    rtl.render(<Fresh />);
    try {
      await rtl.screen.findByText("9.9.9");
      await user.click(rtl.screen.getByRole("button", { name: "Go to Settings" }));
      await rtl.screen.findByText("settingsTab:updates");
      await user.click(rtl.screen.getByRole("button", { name: "Dashboard" }));
      await user.click(rtl.screen.getByRole("button", { name: "Settings" }));
      await rtl.screen.findByText("settingsTab:none");
    } finally {
      rtl.cleanup();
    }
  });

  it("checks for updates only once per session, even across remounts", async () => {
    const { rtl, Fresh } = await freshApp();
    const first = rtl.render(<Fresh />);
    await rtl.screen.findByRole("heading", { level: 1, name: "Dashboard" });
    first.unmount();
    rtl.render(<Fresh />);
    await rtl.screen.findByRole("heading", { level: 1, name: "Dashboard" });
    expect((checkForUpdateMock as Mock).mock.calls).toHaveLength(1);
    rtl.cleanup();
  });
});
