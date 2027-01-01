// @vitest-environment jsdom
/**
 * The real App on one in-memory book: an account saved on any page shows at once on every
 * open tab label, register heading, Accounts tree and Entities list.
 */
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../src/settings";
import type { LedgerAccount } from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let persistedSettings: AppSettings;

vi.mock("../src/book", () => ({ openBook: async () => ({ db: t.db, repos: t.repos }) }));
vi.mock("../src/backup", () => ({
  runScheduledBackupIfDue: async () => ({ status: "skipped", reason: "disabled" }),
}));
vi.mock("../src/updater", () => ({ checkForUpdate: async () => ({ status: "none" }) }));
vi.mock("../src/settings", () => ({
  loadSettings: async () => ({ ...persistedSettings }),
  updateSettings: async (patch: Partial<AppSettings>) => ({ ...persistedSettings, ...patch }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
  revealItemInDir: vi.fn(async () => {}),
}));
vi.mock("../src/pages/DashboardPage", () => ({
  DashboardPage: () => (
    <section>
      <h1>Dashboard</h1>
    </section>
  ),
}));

import App from "../src/App";
import { AccountChangesContext, useAccountChangeSync } from "../src/account-changes";
import { AccountsPage } from "../src/pages/AccountsPage";
import { openAllSidebarGroups } from "./setup/sidebar-open";

type User = ReturnType<typeof userEvent.setup>;

const OLD = "Flow Checking";
let rootAsset: LedgerAccount;

beforeEach(async () => {
  window.localStorage.clear();
  openAllSidebarGroups();
  persistedSettings = {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
  t = openTestDb();
  rootAsset = (await t.repos.ledger.getSystemAccount("root_asset"))!;
  await t.repos.ledger.insertAccount({
    name: OLD,
    type: "ASSET",
    subtype: "bank",
    parent_id: rootAsset.id,
  });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  t.close();
});

const sidebar = (name: string) =>
  within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", { name });

async function goTo(user: User, page: "Accounts" | "Manage Entities") {
  await user.click(sidebar(page));
  await screen.findByRole("heading", {
    level: 1,
    name: page === "Accounts" ? "Accounts" : "Manage Entities",
  });
}

async function openRegisterFromAccounts(user: User) {
  await goTo(user, "Accounts");
  const button = await screen.findByRole("button", { name: OLD });
  const row = button.closest('[role="row"]') as HTMLElement;
  await user.click(within(row).getAllByRole("gridcell")[1]);
  const toolbar = screen.getByRole("toolbar", { name: "Account actions" });
  await user.click(within(toolbar).getByRole("button", { name: "Open" }));
  await screen.findByRole("heading", { level: 1, name: OLD });
}

async function startOnEntitiesAccounts(user: User) {
  await goTo(user, "Manage Entities");
  await waitFor(() => expect(screen.queryByText("Refreshing entities…")).toBeNull());
  await user.click(screen.getByRole("tab", { name: "Accounts" }));
  await screen.findByRole("option", { name: OLD });
}

async function saveNewName(user: User, name: string) {
  const dialog = await screen.findByRole("dialog", { name: "Edit account" });
  const field = await within(dialog).findByLabelText("Name");
  await user.clear(field);
  await user.type(field, name);
  await user.click(within(dialog).getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}

async function renameFromRegister(user: User, name: string) {
  await user.click(await screen.findByRole("button", { name: "Account details" }));
  const view = await screen.findByRole("dialog");
  await user.click(await within(view).findByRole("button", { name: "Edit" }));
  await saveNewName(user, name);
}

async function expectTabAndHeading(name: string) {
  await screen.findByRole("tab", { name });
  expect(screen.queryByRole("tab", { name: OLD })).toBeNull();
  await waitFor(() =>
    expect(screen.getByRole("heading", { level: 1, name, hidden: true })).toBeTruthy(),
  );
}

async function selectRegisterTab(user: User, name: string) {
  await user.click(await screen.findByRole("tab", { name }));
  await screen.findByRole("heading", { level: 1, name });
}

describe("account changes show everywhere at once", () => {
  // Fails if the tab-label refetch ignores the account version, or the register does not
  // reload when its own dialog saves; the Accounts tree is checked on the mounted pinned page.
  it("a rename from the register updates its tab, its heading and the Accounts tree", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await openRegisterFromAccounts(user);

    await renameFromRegister(user, "Renamed One");
    await expectTabAndHeading("Renamed One");

    await goTo(user, "Accounts");
    await screen.findByRole("button", { name: "Renamed One" });
    expect(screen.queryByRole("button", { name: OLD })).toBeNull();
  });

  // Fails if the mounted Entities page does not reload when another page changes an account.
  it("a rename from the register updates the mounted Entities list", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await openRegisterFromAccounts(user);
    await startOnEntitiesAccounts(user);
    await selectRegisterTab(user, OLD);

    await renameFromRegister(user, "Renamed Two");
    await expectTabAndHeading("Renamed Two");

    await goTo(user, "Manage Entities");
    await screen.findByRole("option", { name: "Renamed Two" });
    expect(screen.queryByRole("option", { name: OLD })).toBeNull();
  });

  // Fails if the mounted Accounts page does not reload when the register changes an account.
  it("a rename from the register updates the mounted Accounts page while it is hidden", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await openRegisterFromAccounts(user);
    await renameFromRegister(user, "Renamed Three");
    await expectTabAndHeading("Renamed Three");
    // The Accounts page was never left: it shows the new name without a remount.
    expect(screen.getByRole("button", { name: "Renamed Three", hidden: true })).toBeTruthy();
    expect(screen.queryByRole("button", { name: OLD, hidden: true })).toBeNull();
  });

  // Fails if the Accounts save does not announce the change to the tab labels and register.
  it("a rename from Accounts updates the register's tab and heading", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await openRegisterFromAccounts(user);
    await goTo(user, "Accounts");
    await user.click(
      within(screen.getByRole("toolbar", { name: "Account actions" })).getByRole("button", {
        name: "Edit",
      }),
    );
    await saveNewName(user, "Renamed Four");

    await expectTabAndHeading("Renamed Four");
    await screen.findByRole("button", { name: "Renamed Four" });
  });

  // Fails if the Entities save does not announce the change to the tab labels and register.
  it("a rename from Entities updates the register's tab and heading", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await openRegisterFromAccounts(user);
    await startOnEntitiesAccounts(user);
    await user.click(screen.getByRole("option", { name: OLD }));
    await user.click(screen.getByRole("button", { name: `Edit ${OLD}` }));
    await saveNewName(user, "Renamed Five");

    await expectTabAndHeading("Renamed Five");
    await screen.findByRole("option", { name: "Renamed Five" });
  });
});

describe("account change edge cases", () => {
  // Fails if a failed label refetch drops the labels it had (tabs would read "Account <id>").
  it("keeps the old tab labels when the label refetch fails", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await openRegisterFromAccounts(user);
    const real = t.repos.ledger.listAccounts.bind(t.repos.ledger);
    let appCalls = 0;
    const spy = vi.spyOn(t.repos.ledger, "listAccounts").mockImplementation(() => {
      if (new Error().stack?.includes("/src/App.tsx")) {
        appCalls += 1;
        return Promise.reject(new Error("labels down"));
      }
      return real();
    });
    try {
      await renameFromRegister(user, "Renamed Six");
      await screen.findByRole("heading", { level: 1, name: "Renamed Six" });
      await waitFor(() => expect(appCalls).toBeGreaterThan(0));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.getByRole("tab", { name: OLD })).toBeTruthy();
      expect(screen.queryByRole("tab", { name: /^Account \d+/ })).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  // Fails if the hook reloads on first mount, reloads for the change it announced itself, or
  // ignores a change made elsewhere.
  it("reloads only for changes made elsewhere, never on first mount", async () => {
    const reload = vi.fn();
    let bump = () => {};
    let own = () => {};
    function Probe() {
      own = useAccountChangeSync(reload);
      return null;
    }
    function Host() {
      const [version, setVersion] = useState(3);
      bump = () => setVersion((n) => n + 1);
      return (
        <AccountChangesContext.Provider value={{ version, notify: () => setVersion((n) => n + 1) }}>
          <Probe />
        </AccountChangesContext.Provider>
      );
    }
    render(<Host />);
    expect(reload).not.toHaveBeenCalled();
    act(() => own());
    expect(reload).not.toHaveBeenCalled();
    act(() => bump());
    expect(reload).toHaveBeenCalledTimes(1);
  });

  // Fails if the reload another page causes clears an error alert already on screen.
  it("keeps an Accounts error alert through a reload from another page", async () => {
    const user = userEvent.setup();
    let bump = () => {};
    const ledger = new Proxy(t.repos.ledger, {
      get(target, prop, receiver) {
        if (prop === "updateAccount") return () => Promise.reject(new Error("close boom"));
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    function Host() {
      const [version, setVersion] = useState(0);
      bump = () => setVersion((n) => n + 1);
      return (
        <AccountChangesContext.Provider value={{ version, notify: () => setVersion((n) => n + 1) }}>
          <AccountsPage repos={{ ...t.repos, ledger }} onOpenRegister={vi.fn()} />
        </AccountChangesContext.Provider>
      );
    }
    render(<Host />);
    const button = await screen.findByRole("button", { name: OLD });
    const row = button.closest('[role="row"]') as HTMLElement;
    await user.click(within(row).getAllByRole("gridcell")[1]);
    const toolbar = screen.getByRole("toolbar", { name: "Account actions" });
    await user.click(within(toolbar).getByRole("button", { name: "Close account" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "Close account" })).getByRole("button", {
        name: "Close account",
      }),
    );
    await screen.findByText(/close boom/);
    const flow = (await t.repos.ledger.listAccounts()).find((a) => a.name === OLD)!;
    await t.repos.ledger.updateAccount(flow.id, { name: "Renamed Seven" });
    act(() => bump());
    await screen.findByRole("button", { name: "Renamed Seven" });
    expect(screen.getByText(/close boom/)).toBeTruthy();
  });

  // Fails if an Accounts "could not load" error outlives a successful reload from another page.
  it("clears an Accounts load error after a successful reload from another page", async () => {
    let failing = false;
    let bump = () => {};
    const ledger = new Proxy(t.repos.ledger, {
      get(target, prop, receiver) {
        if (prop === "listAccounts") {
          return () =>
            failing
              ? Promise.reject(new Error("load boom"))
              : (target.listAccounts as () => Promise<unknown>)();
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    function Host() {
      const [version, setVersion] = useState(0);
      bump = () => setVersion((n) => n + 1);
      return (
        <AccountChangesContext.Provider value={{ version, notify: () => setVersion((n) => n + 1) }}>
          <AccountsPage repos={{ ...t.repos, ledger }} onOpenRegister={vi.fn()} />
        </AccountChangesContext.Provider>
      );
    }
    render(<Host />);
    await screen.findByRole("button", { name: OLD });
    failing = true;
    act(() => bump());
    await screen.findByText(/load boom/);
    failing = false;
    act(() => bump());
    await waitFor(() => expect(screen.queryByText(/load boom/)).toBeNull());
  });

  // Fails if announcing an Accounts archive is dropped: the open register keeps the old name
  // in its tab label (archive does not rename, so a rename made first proves the refetch).
  it("announces an Accounts archive to the tab labels", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await openRegisterFromAccounts(user);
    await goTo(user, "Accounts");
    const flow = (await t.repos.ledger.listAccounts()).find((a) => a.name === OLD)!;
    await t.repos.ledger.updateAccount(flow.id, { name: "Quietly Renamed" });
    const toolbar = screen.getByRole("toolbar", { name: "Account actions" });
    await user.click(within(toolbar).getByRole("button", { name: "Close account" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "Close account" })).getByRole("button", {
        name: "Close account",
      }),
    );
    await screen.findByText(/Closed account/);
    await screen.findByRole("tab", { name: "Quietly Renamed" });
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { level: 1, name: "Quietly Renamed", hidden: true }),
      ).toBeTruthy(),
    );
  });
});
