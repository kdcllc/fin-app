// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "../support/typed-mock";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../../src/settings";
import type { LedgerAccount, Repositories } from "../../src/core";
import type { PageId } from "../../src/shell/pages";
import { openTestDb, type TestDb } from "../support/test-db";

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
  statements: { listImports: vi.fn(async () => []) },
} as unknown as Repositories;
const dbStub = { marker: "db" };
const openBookMock = mockTaking<[string]>()(async () => ({ db: dbStub, repos: reposStub }));
const checkForUpdateMock = vi.fn(
  async () => ({ status: "available", version: "9.9.9" }) as unknown,
);
const runBackupMock = vi.fn(async () => ({ status: "skipped", reason: "disabled" }) as unknown);
const pageProps: Record<string, Record<string, unknown>> = {};
const mounts: Record<string, number> = {};
const fixturePath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../fixtures/statements/ofx/checking-v1.ofx",
);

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
    React.useEffect(() => {
      mounts[name] = (mounts[name] ?? 0) + 1;
    }, []);
    return (
      <section>
        <h1>{name}</h1>
        {extra?.(props)}
      </section>
    );
  };
}

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: async () => fixturePath }));
vi.mock("../../src/statement-file", () => ({
  readStatementFile: async (p: string) => new Uint8Array(readFileSync(p)),
}));
vi.mock("../../src/ai-settings", () => ({
  loadAiSettings: async () => ({
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 16384,
    sqlToolEnabled: false,
  }),
}));

vi.mock("../../src/pages/ChatPage", () => ({ ChatPage: stub("Ask") }));
vi.mock("../../src/pages/DashboardPage", () => ({ DashboardPage: stub("Dashboard") }));
vi.mock("../../src/pages/AccountsPage", () => ({ AccountsPage: stub("Accounts") }));
// The real StatementsPage, wrapped only to count mounts and capture props; the Import page
// mounts it for the statement it detects.
vi.mock("../../src/pages/StatementsPage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/pages/StatementsPage")>();
  return {
    StatementsPage: (props: React.ComponentProps<typeof actual.StatementsPage>) => {
      pageProps.Statements = props as unknown as Record<string, unknown>;
      React.useEffect(() => {
        mounts.Statements = (mounts.Statements ?? 0) + 1;
      }, []);
      return <actual.StatementsPage {...props} />;
    },
  };
});

import App, { KeepAlivePinnedPages } from "../../src/App";

function baseSettings(): AppSettings {
  return {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
}

const nav = () => screen.getByRole("navigation", { name: "Main" });
const go = (user: ReturnType<typeof userEvent.setup>, name: string) =>
  user.click(within(nav()).getByRole("button", { name }));

async function ready() {
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole("heading", { level: 1, name: "Dashboard" });
  return user;
}

beforeEach(() => {
  persistedSettings = baseSettings();
  for (const k of Object.keys(pageProps)) delete pageProps[k];
  for (const k of Object.keys(mounts)) delete mounts[k];
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-density");
});

afterEach(() => {
  cleanup();
});

describe("keep-alive Import and Ask pages", () => {
  it("keeps the real Import page, its statement importer state and instance across navigation", async () => {
    const user = await ready();
    await go(user, "Import");
    await user.click(await screen.findByRole("button", { name: "Choose file" }));
    await screen.findByText("Bank statement · OFX · checking-v1.ofx");
    const select = (await screen.findByLabelText("Import into")) as HTMLSelectElement;
    await user.selectOptions(select, "Checking Z");
    expect(select.selectedOptions[0]?.textContent).toBe("Checking Z");
    await waitFor(() => expect(mounts.Statements).toBe(1));
    expect(pageProps.Statements?.active).toBe(true);

    await go(user, "Dashboard");
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    // The Import page is still mounted but hidden, and its importer is told it is inactive.
    expect(pageProps.Statements?.active).toBe(false);
    const hiddenSelect = document.querySelector("[hidden] select") as HTMLSelectElement | null;
    expect(hiddenSelect).not.toBeNull();
    expect(hiddenSelect?.closest("[hidden]")).not.toBeNull();
    expect(screen.queryByRole("combobox", { name: "Import into" })).toBeNull();
    expect(screen.queryByRole("heading", { level: 1, name: "Import" })).toBeNull();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);

    await go(user, "Import");
    await screen.findByRole("heading", { level: 1, name: "Import" });
    expect(pageProps.Statements?.active).toBe(true);
    await waitFor(() => expect(mounts.Statements).toBe(1));
    expect(screen.getByText("Bank statement · OFX · checking-v1.ofx")).toBeTruthy();
    expect(
      (screen.getByLabelText("Import into") as HTMLSelectElement).selectedOptions[0]?.textContent,
    ).toBe("Checking Z");
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("keeps the Ask page mounted (hidden) after first visit", async () => {
    const user = await ready();
    await go(user, "Ask");
    await screen.findByRole("heading", { level: 1, name: "Ask" });
    expect(pageProps.Ask?.active).toBe(true);
    await go(user, "Dashboard");
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    expect(pageProps.Ask?.active).toBe(false);
    expect(document.querySelector("[hidden] h1")?.textContent).toBe("Ask");
    await go(user, "Ask");
    await screen.findByRole("heading", { level: 1, name: "Ask" });
    expect(mounts.Ask).toBe(1);
  });

  it("drops kept-alive pages when the book (repos) changes", () => {
    const noop = async () => {};
    // Two real, separate books: a new repos object is what a book switch hands the pinned pages.
    const book = openTestDb();
    const otherBook = openTestDb();
    const props = (
      books: TestDb,
      pageId: PageId,
    ): React.ComponentProps<typeof KeepAlivePinnedPages> => ({
      pageId,
      repos: books.repos,
      db: books.db,
      settings: baseSettings(),
      appBusy: false,
      onBusyChange: () => {},
      onSettingsUpdate: noop,
      onOpenRegister: () => {},
      onReconcile: () => {},
      onOpenProposals: () => {},
      focusChangeSetId: null,
    });
    try {
      const view = render(<KeepAlivePinnedPages {...props(book, "ask")} />);
      expect(mounts.Ask).toBe(1);
      view.rerender(<KeepAlivePinnedPages {...props(book, "dashboard")} />);
      expect(document.querySelector("[hidden] h1")?.textContent).toBe("Ask");
      expect(mounts.Ask).toBe(1);
      view.rerender(<KeepAlivePinnedPages {...props(otherBook, "dashboard")} />);
      expect(document.querySelector("[hidden] h1")).toBeNull();
      view.rerender(<KeepAlivePinnedPages {...props(otherBook, "ask")} />);
      expect(mounts.Ask).toBe(2);
    } finally {
      cleanup();
      book.close();
      otherBook.close();
    }
  });

  it("does not keep other pages alive: Dashboard remounts", async () => {
    const user = await ready();
    await waitFor(() => expect(mounts.Dashboard).toBe(1));
    await go(user, "Accounts");
    await screen.findByRole("heading", { level: 1, name: "Accounts" });
    await go(user, "Dashboard");
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await waitFor(() => expect(mounts.Dashboard).toBe(2));
    expect(document.querySelectorAll("[hidden] h1")).toHaveLength(0);
  });

  it("wraps keep-alive pages with the hidden attribute only and leaves tabpanel ARIA alone", async () => {
    const user = await ready();
    await go(user, "Import");
    await screen.findByRole("heading", { level: 1, name: "Import" });
    await go(user, "Dashboard");
    const hiddenH1 = document.querySelector("[hidden] h1");
    expect(hiddenH1?.textContent).toBe("Import");
    const wrapper = hiddenH1?.closest("[hidden]") as HTMLElement;
    expect(wrapper.getAttribute("class")).toBeNull();
    expect(wrapper.getAttribute("style")).toBeNull();
    const panel = screen.getByRole("tabpanel");
    expect(panel.getAttribute("aria-labelledby")).not.toBeNull();
  });
});
