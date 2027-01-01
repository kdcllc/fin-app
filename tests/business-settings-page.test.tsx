// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "./support/typed-mock";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  archiveBusiness,
  createBusiness,
  createCustomer,
  listBusinesses,
  type Repositories,
} from "../src/core";
import type { AppSettings } from "../src/settings";
import { openTestDb, type TestDb } from "./support/test-db";

/**
 * Business settings page (task 08): sidebar entry, Settings card entry, numbering scope controls,
 * and the startup statement-archive rename hook, over a real in-memory database. Only the Tauri
 * bridges are mocked.
 */

let t: TestDb;
let repos: Repositories;
let persistedSettings: AppSettings;
const openBookMock = mockTaking<[string]>()(async () => ({ db: t.db, repos: t.repos }));
const renameMock = vi.hoisted(() => vi.fn());
const sharedState = vi.hoisted(() => ({ value: "read_only" }));

vi.mock("../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: (path: string) => openBookMock(path),
}));
vi.mock("../src/statement-archive-renames", () => ({
  startStatementArchiveRenames: (...args: unknown[]) => renameMock(...args),
}));
vi.mock("../src/SharedBookGate", () => ({
  SharedBookGate: (props: {
    onOpened: (result: { localPath: string; status: unknown }) => Promise<void>;
  }) => (
    <button
      type="button"
      onClick={() =>
        void props.onOpened({
          localPath: "/tmp/local-copy/fin-app.db",
          status: { mode: "shared", state: sharedState.value },
        })
      }
    >
      Open shared book
    </button>
  ),
}));
vi.mock("../src/SharedStatusBar", () => ({
  SharedStatusBar: () => null,
  SharedStatusPanel: () => null,
  SharedStatusAlerts: () => null,
}));
vi.mock("../src/shared-book-status", () => ({
  STATUS_POLL_MS: 15_000,
  useSharedBookStatus: () => null,
  hasSharedAlerts: () => false,
}));
vi.mock("../src/modules/business/invoice-files", () => ({
  archiveInvoiceDocuments: vi.fn(),
  attachInvoiceFile: vi.fn(),
  readLogoPng: vi.fn(),
  readTrackerWorkbook: vi.fn(),
}));
vi.mock("../src/backup", () => ({
  backupNow: vi.fn(),
  listBackups: vi.fn(async () => []),
  restoreBackup: vi.fn(async () => {}),
  runScheduledBackupIfDue: vi.fn(async () => ({ status: "skipped", reason: "disabled" })),
}));
vi.mock("../src/updater", () => ({
  checkForUpdate: vi.fn(async () => ({ status: "none" })),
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
vi.mock("../src/ai-settings", () => ({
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
vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(async () => {}),
  openUrl: vi.fn(async () => {}),
}));

import App from "../src/App";
import { AccountChangesContext } from "../src/account-changes";
import { BusinessSettingsSection } from "../src/modules/business/BusinessSettingsSection";
import { CustomersPage } from "../src/modules/business/pages/CustomersPage";

function nav() {
  return screen.getByRole("navigation", { name: "Main" });
}

beforeEach(() => {
  t = openTestDb();
  repos = t.repos;
  persistedSettings = {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
  openBookMock.mockClear();
  renameMock.mockReset();
});

afterEach(() => {
  cleanup();
  t.close();
});

/** The Business card on the Modules screen. */
async function businessModuleCard(): Promise<HTMLElement> {
  return waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-module="business"]');
    if (el === null) throw new Error("Business card not shown yet");
    return el;
  });
}

describe("Business settings page entry points", () => {
  it("the sidebar entry opens the page with its header and the section content", async () => {
    await createBusiness(repos, { name: "Acme Studio" });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await user.click(await within(nav()).findByRole("button", { name: "Business settings" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Business settings" }),
    ).toBeTruthy();
    expect(
      screen.getByText("Profile, taxes, accounts, invoices, email and late fees"),
    ).toBeTruthy();
    expect(await screen.findByRole("form", { name: "Business profile" })).toBeTruthy();
  });

  it("with no business: Modules Settings button -> page -> create business reveals the Business group", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    expect(within(nav()).queryByRole("button", { name: "Business settings" })).toBeNull();

    await user.click(within(nav()).getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("tab", { name: "Modules" }));
    await user.click(
      await within(await businessModuleCard()).findByRole("button", { name: "Install" }),
    );
    await screen.findByText("Business installed.");
    await user.click(
      within(await businessModuleCard()).getByRole("button", { name: "Business settings" }),
    );
    await screen.findByRole("heading", { level: 1, name: "Business settings" });
    await user.click(await screen.findByRole("button", { name: "Create business" }));
    await user.type(await screen.findByLabelText(/Business name/), "Acme Studio");
    await user.click(screen.getByRole("button", { name: "Create business" }));

    // onBusinessesChanged re-counts, so the Business group appears
    await within(nav()).findByRole("button", { name: "Invoices" });
    expect(within(nav()).getByRole("button", { name: "Business settings" })).toBeTruthy();
    expect(await listBusinesses(repos)).toHaveLength(1);
  });

  it("the Modules tab Settings button opens Business settings for an installed Business", async () => {
    await createBusiness(repos, { name: "Acme Studio" });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await user.click(within(nav()).getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("tab", { name: "Modules" }));
    await user.click(
      within(await businessModuleCard()).getByRole("button", { name: "Business settings" }),
    );
    expect(
      await screen.findByRole("heading", { level: 1, name: "Business settings" }),
    ).toBeTruthy();
  });
});

describe("Deposits & Matching link through the real App", () => {
  it("opens the chosen business on Tax & accounts, every time", async () => {
    await createBusiness(repos, { name: "First Shop" });
    await createBusiness(repos, { name: "Second Shop" });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    for (let round = 0; round < 2; round++) {
      await user.click(await within(nav()).findByRole("button", { name: "Deposits & Matching" }));
      await user.selectOptions(
        await screen.findByRole("combobox", { name: "Business" }),
        "Second Shop",
      );
      await user.click(await screen.findByRole("button", { name: "Open Business settings" }));
      await screen.findByRole("heading", { level: 1, name: "Business settings" });
      const tax = await screen.findByRole("tab", { name: "Tax & accounts" });
      expect(tax.getAttribute("aria-selected")).toBe("true");
      expect(screen.getByRole("button", { name: "Second Shop", pressed: true })).toBeTruthy();
    }
  });
});

describe("register that stays open while a business is added or archived", () => {
  it("shows both business buttons after the first business, and keeps them when it is archived", async () => {
    const asset = (await repos.ledger.listAccounts()).find(
      (a) => a.type === "ASSET" && a.parent_id === null,
    )!;
    await repos.ledger.insertAccount({
      name: "Shop Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: asset.id,
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await user.click(within(nav()).getByRole("button", { name: "Accounts" }));
    await user.dblClick(await screen.findByText("Shop Checking"));
    const bar = await screen.findByRole("toolbar", { name: "Register actions" });
    await within(bar).findByRole("button", { name: "Add transaction" });
    await new Promise((r) => setTimeout(r, 100));
    expect(within(bar).queryByRole("button", { name: "Business…" })).toBeNull();
    expect(within(bar).queryByRole("button", { name: "Apply to invoices" })).toBeNull();

    await user.click(within(nav()).getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("tab", { name: "Modules" }));
    await user.click(
      await within(await businessModuleCard()).findByRole("button", { name: "Install" }),
    );
    await screen.findByText("Business installed.");
    await user.click(
      within(await businessModuleCard()).getByRole("button", { name: "Business settings" }),
    );
    await user.click(await screen.findByRole("button", { name: "Create business" }));
    await user.type(await screen.findByLabelText(/Business name/), "Acme Studio");
    await user.click(screen.getByRole("button", { name: "Create business" }));
    await within(nav()).findByRole("button", { name: "Invoices" });

    await user.click(screen.getByRole("tab", { name: /Shop Checking/ }));
    const open = await screen.findByRole("toolbar", { name: "Register actions" });
    expect(await within(open).findByRole("button", { name: "Business…" })).toBeTruthy();
    expect(await within(open).findByRole("button", { name: "Apply to invoices" })).toBeTruthy();

    // Archived still counts as existing: the buttons stay.
    await user.click(within(nav()).getByRole("button", { name: "Business settings" }));
    await user.click(await screen.findByRole("button", { name: "Archive" }));
    await screen.findByText("Acme Studio was archived.");
    await user.click(screen.getByRole("tab", { name: /Shop Checking/ }));
    await new Promise((r) => setTimeout(r, 200));
    const again = await screen.findByRole("toolbar", { name: "Register actions" });
    expect(within(again).queryByRole("button", { name: "Business…" })).not.toBeNull();
    expect(within(again).queryByRole("button", { name: "Apply to invoices" })).not.toBeNull();
  }, 20000);

  it("announces an archived business to open pages", async () => {
    await createBusiness(repos, { name: "Acme Studio" });
    const notify = vi.fn();
    render(
      <AccountChangesContext.Provider value={{ version: 0, notify }}>
        <BusinessSettingsSection repos={repos} />
      </AccountChangesContext.Provider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Archive" }));
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  });
});

describe("archived-only note", () => {
  const ONE =
    "Invoicing is off because your business is archived. Unarchive it below, or add a new one.";
  const MANY =
    "Invoicing is off because your businesses are archived. Unarchive one below, or add a new one.";

  it("shows the singular note when the only business is archived", async () => {
    const b = await createBusiness(repos, { name: "Acme Studio" });
    await archiveBusiness(repos, b.id, true);
    render(<BusinessSettingsSection repos={repos} />);
    expect(await screen.findByText(ONE)).toBeTruthy();
  });

  it("shows the plural note when two businesses are archived", async () => {
    for (const name of ["First Shop", "Second Shop"]) {
      const b = await createBusiness(repos, { name });
      await archiveBusiness(repos, b.id, true);
    }
    render(<BusinessSettingsSection repos={repos} />);
    expect(await screen.findByText(MANY)).toBeTruthy();
    expect(screen.queryByText(ONE)).toBeNull();
  });

  it("is absent while any business is still active", async () => {
    await createBusiness(repos, { name: "First Shop" });
    const second = await createBusiness(repos, { name: "Second Shop" });
    await archiveBusiness(repos, second.id, true);
    render(<BusinessSettingsSection repos={repos} />);
    await screen.findByRole("list", { name: "Businesses" });
    expect(screen.queryByText(/Invoicing is off because/)).toBeNull();
  });

  it("is absent with no business", async () => {
    render(<BusinessSettingsSection repos={repos} />);
    await screen.findByText("No business yet");
    expect(screen.queryByText(/Invoicing is off because/)).toBeNull();
  });

  it("disappears after Unarchive", async () => {
    const b = await createBusiness(repos, { name: "Acme Studio" });
    await archiveBusiness(repos, b.id, true);
    render(<BusinessSettingsSection repos={repos} />);
    await screen.findByText(ONE);
    await userEvent.click(await screen.findByRole("button", { name: "Unarchive" }));
    await waitFor(() => expect(screen.queryByText(ONE)).toBeNull());
  });
});

describe("statement-archive rename startup hook", () => {
  it("runs after the book opens, not read-only, and shows a notice only when files were renamed", async () => {
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await waitFor(() => expect(renameMock).toHaveBeenCalledTimes(1));
    const [passedRepos, opts] = renameMock.mock.calls[0] as [
      Repositories,
      {
        readOnly: boolean;
        onSummary: (s: { renamed: number; missing: number; errors: number }) => void;
      },
    ];
    expect(passedRepos).toBe(repos);
    expect(opts.readOnly).toBe(false);

    React.act(() => opts.onSummary({ renamed: 0, missing: 2, errors: 1 }));
    expect(screen.queryByText(/statement files?$/)).toBeNull();
    React.act(() => opts.onSummary({ renamed: 3, missing: 0, errors: 0 }));
    expect(await screen.findByText("Renamed 3 statement files")).toBeTruthy();
  });
});

describe("statement-archive rename in a shared book session", () => {
  async function openShared(state: string) {
    sharedState.value = state;
    persistedSettings = { ...persistedSettings, bookMode: "shared" };
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Open shared book" }));
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await waitFor(() => expect(renameMock).toHaveBeenCalledTimes(1));
    return renameMock.mock.calls[0] as [Repositories, { readOnly: boolean }];
  }

  it("passes readOnly: true when the shared session is read-only", async () => {
    const [, opts] = await openShared("read_only");
    expect(opts.readOnly).toBe(true);
  });

  it("passes readOnly: false when the shared session can write", async () => {
    const [, opts] = await openShared("editing");
    expect(opts.readOnly).toBe(false);
  });
});

describe("numbering scope controls", () => {
  async function renderSection(): Promise<ReturnType<typeof userEvent.setup>> {
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} onBusinessesChanged={vi.fn()} />);
    const save = await screen.findByRole("button", { name: "Save business" });
    await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole("tab", { name: "Invoices & estimates" }));
    return user;
  }

  async function scopeOf(id: number) {
    return (await repos.businesses.getBusiness(id))!.seq_scope;
  }

  it("the radio group saves seq_scope and shows the ACME preview, tokens and disabled next number", async () => {
    const biz = await createBusiness(repos, { name: "Acme Studio" });
    const user = await renderSection();
    const group = screen.getByRole("group", { name: "Invoice numbering" });
    expect(within(group).getByLabelText("One sequence for the business")).toHaveProperty(
      "checked",
      true,
    );
    expect(screen.getByText(/\{YYYY\} \{YY\} \{MM\} \{CUST\} \{SEQ:n\}/)).toBeTruthy();
    expect(screen.getByText(/\{CUST\} is the customer code/)).toBeTruthy();

    const pattern = screen.getByLabelText("Invoice number pattern");
    await user.clear(pattern);
    await user.type(pattern, "{{CUST}-{{SEQ:3}");
    expect(screen.getByRole("status", { name: "Next number preview" }).textContent).toContain(
      "Next invoice: ACME-001",
    );

    await user.click(within(group).getByLabelText("Separate sequence per customer"));
    const next = screen.getByLabelText("Next invoice number") as HTMLInputElement;
    expect(next.disabled).toBe(true);
    expect(
      screen.getByText(
        "Each customer has its own invoice sequence (set it on the customer). Credit notes and estimates keep their own counters.",
      ),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save business" }));
    await screen.findByText("Business saved.");
    expect(await scopeOf(biz.id)).toBe("customer");
  });

  it("renders the core guard error (role=alert) and does not save when {CUST} is missing", async () => {
    const biz = await createBusiness(repos, { name: "Acme Studio" });
    const user = await renderSection();
    await user.click(screen.getByLabelText("Separate sequence per customer"));
    await user.click(screen.getByRole("button", { name: "Save business" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("per-customer numbering needs {CUST} in the number pattern");
    expect(await scopeOf(biz.id)).toBe("business");
  });
});

describe("customer next sequence and code on the Customers page", () => {
  it("shows Next invoice sequence only in customer scope and saves it", async () => {
    const biz = await createBusiness(repos, { name: "Acme Studio" });
    await createCustomer(repos, { business_id: biz.id, name: "Alpha Co", external_id: "ALPHA" });
    const user = userEvent.setup();
    const { unmount } = render(<CustomersPage repos={repos} onOpenPage={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Add customer" }));
    await screen.findByLabelText("Customer code");
    expect(screen.queryByLabelText("Next invoice sequence")).toBeNull();
    unmount();

    await repos.businesses.updateBusiness(biz.id, {
      number_pattern: "{CUST}-{SEQ:3}",
      seq_scope: "customer",
    });
    render(<CustomersPage repos={repos} onOpenPage={vi.fn()} />);
    const table = await screen.findByRole("table", { name: "Customers" });
    const row = (await within(table).findByText("Alpha Co")).closest("tr") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "Edit" }));
    const seq = await screen.findByLabelText("Next invoice sequence");
    await user.clear(seq);
    await user.type(seq, "7");
    await user.click(screen.getByRole("button", { name: "Save customer" }));
    await screen.findByText("Customer saved.");
    const [saved] = await repos.businesses.listCustomers(biz.id, false);
    expect(saved.next_seq).toBe(7);
  });

  it("renders the customer-code validation error", async () => {
    const biz = await createBusiness(repos, { name: "Acme Studio" });
    await createCustomer(repos, { business_id: biz.id, name: "Alpha Co", external_id: "ALPHA" });
    const user = userEvent.setup();
    render(<CustomersPage repos={repos} onOpenPage={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Add customer" }));
    await user.type(await screen.findByLabelText(/^Name/), "Beta");
    await user.type(screen.getByLabelText("Customer code"), "alpha");
    await user.click(screen.getByRole("button", { name: "Save customer" }));
    expect(await screen.findByText("customer code is already used by Alpha Co")).toBeTruthy();
  });
});
