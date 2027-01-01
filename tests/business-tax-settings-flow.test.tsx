// @vitest-environment jsdom
/**
 * Business settings, reports, tax lines and the register through the REAL App shell over a temp
 * test database. Only Tauri bridges and external services are mocked. All data is invented.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "./support/typed-mock";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  businessProfitLoss,
  businessTaxReport,
  createBusiness,
  getTransactionBusiness,
  listBusinessAccounts,
  setTransactionBusiness,
  type Repositories,
} from "../src/core";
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

import { RegisterPage } from "../src/pages/RegisterPage";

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

describe("settings to reports to tax lines to the register (R2)", () => {
  it("keeps the profit report and the tax report in step after a transaction is excluded", async () => {
    const user = userEvent.setup();
    const bank = await account("Op Checking", "ASSET", "root_asset");
    const sales = await account("Sales", "INCOME", "root_income");
    const supplies = await account("Supplies", "EXPENSE", "root_expense");
    const rent = await account("Shop Rent", "EXPENSE", "root_expense");
    const biz = (await createBusiness(repos, { name: "Acme Studio" })).id;
    await txn("2026-02-01", bank, sales, 90000);
    await txn("2026-03-01", supplies, bank, 8000);
    const rentTxn = await txn("2026-04-01", rent, bank, 12000);

    const { App, render, waitFor, fireEvent } = await freshApp();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });

    // --- Business settings: structure, tax form and accounts
    await goTo(user, "Business settings");
    const save = await screen.findByRole("button", { name: "Save business" });
    await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole("tab", { name: "Tax & accounts" }));
    await user.selectOptions(screen.getByLabelText("Legal structure"), "sole_proprietor");
    expect((screen.getByLabelText("Taxed as") as HTMLSelectElement).value).toBe("schedule_c");
    await user.click(screen.getByRole("combobox", { name: "Business accounts" }));
    await user.click(screen.getByRole("option", { name: "Op Checking" }));
    await user.click(screen.getByRole("button", { name: "Save business" }));
    await screen.findByText("Business saved.");
    expect(await listBusinessAccounts(repos, biz)).toEqual([bank]);
    expect((await repos.businesses.getBusiness(biz))?.tax_treatment).toBe("schedule_c");

    // --- Business reports: income, expenses and profit
    await goTo(user, "Business Reports");
    const figures = async () => within(await screen.findByLabelText("Profit and loss figures"));
    await waitFor(async () =>
      expect((await figures()).getByText("Expenses").nextElementSibling?.textContent).toBe(
        "$200.00",
      ),
    );
    expect((await figures()).getByText("Income").nextElementSibling?.textContent).toBe("$900.00");
    expect((await figures()).getByText("Profit").nextElementSibling?.textContent).toBe("$700.00");

    // --- Tax tab: give Supplies a line
    await user.click(screen.getByRole("tab", { name: "Tax" }));
    const totals = () => screen.getByLabelText("Tax line totals").textContent ?? "";
    await waitFor(() => expect(totals()).toContain("$200.00"));
    const picker = (await screen.findByLabelText("Tax line for Supplies")) as HTMLSelectElement;
    await user.selectOptions(picker, "schedule_c.supplies");
    await user.click(screen.getByRole("button", { name: "Set line for Supplies" }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Needs a tax line (1)" })).toBeTruthy(),
    );
    const expenseRow = within(screen.getByRole("table", { name: "Expenses" }))
      .getByText(/Supplies/)
      .closest("tr") as HTMLTableRowElement;
    expect(expenseRow.cells[0].textContent).toBe("22");
    expect(expenseRow.textContent).toContain("$80.00");
    expect(totals()).toContain("$200.00");

    // --- Register: take the rent transaction out of the business
    await goTo(user, "Accounts");
    await user.click(await screen.findByRole("button", { name: "Op Checking" }));
    await screen.findByRole("heading", { level: 1, name: "Op Checking" });
    fireEvent.click(await screen.findByRole("button", { name: "Show all dates" }));
    const row = await waitFor(() => {
      const el = document.querySelector(`tr[data-transaction-id="${rentTxn}"]`);
      if (el === null) throw new Error("rent row not shown");
      return el as HTMLElement;
    });
    await user.click(row);
    const businessButton = await screen.findByRole("button", { name: "Business…" });
    await waitFor(() => expect((businessButton as HTMLButtonElement).disabled).toBe(false));
    await user.click(businessButton);
    const choice = (await screen.findByRole("option", { name: "Not business" })).closest(
      "select",
    ) as HTMLSelectElement;
    await user.selectOptions(choice, "none");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(async () =>
      expect((await getTransactionBusiness(repos, rentTxn)).override).toBeNull(),
    );

    // --- Back in the reports: totals and the tax report agree on the smaller book
    await goTo(user, "Business Reports");
    await waitFor(async () =>
      expect((await figures()).getByText("Expenses").nextElementSibling?.textContent).toBe(
        "$80.00",
      ),
    );
    expect((await figures()).getByText("Profit").nextElementSibling?.textContent).toBe("$820.00");
    await user.click(screen.getByRole("tab", { name: "Tax" }));
    await waitFor(() => expect(totals()).toContain("$820.00"));
    expect(totals()).toContain("$80.00");
    expect(screen.queryByLabelText("Tax line for Shop Rent")).toBeNull();
    const pl = await businessProfitLoss(repos, biz, { year: 2026, basis: "cash" });
    const tax = await businessTaxReport(repos, biz, { year: 2026, basis: "cash" });
    expect([pl.expense_cents, tax.expense_cents]).toEqual([8000, 8000]);
    expect([pl.profit_cents, tax.net_cents]).toEqual([82000, 82000]);
    // A long flow through several pages: under a loaded full run it can pass 5 s.
  }, 15_000);
});

describe("Go to Settings through the real app and the real Settings page (B2)", () => {
  it("opens Updates each time it is clicked, even after another tab was chosen", async () => {
    update.result = {
      status: "available",
      version: "9.9.9",
      notes: "",
      date: "2026-06-01",
    } as never;
    const user = userEvent.setup();
    const { App, render } = await freshApp();
    render(<App />);
    expect(await screen.findByText("9.9.9")).toBeTruthy();
    const go = () => screen.getByRole("button", { name: "Go to Settings" });

    await user.click(go());
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    expect(
      (await screen.findByRole("tab", { name: "Updates" })).getAttribute("aria-selected"),
    ).toBe("true");

    // Choose another tab, then use the banner again: it must land on Updates once more.
    await user.click(screen.getByRole("tab", { name: "Backups" }));
    expect(screen.getByRole("tab", { name: "Backups" }).getAttribute("aria-selected")).toBe("true");
    await user.click(go());
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Updates" }).getAttribute("aria-selected")).toBe(
        "true",
      ),
    );
    expect(screen.getByRole("tab", { name: "Backups" }).getAttribute("aria-selected")).toBe(
      "false",
    );

    // A third time, from another page.
    await goTo(user, "Dashboard");
    await user.click(go());
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Updates" }).getAttribute("aria-selected")).toBe(
        "true",
      ),
    );
  });
});

describe("register dates and sorting", () => {
  it("moves From to the new month when a register tab is shown again (rollover, real shell)", async () => {
    const user = userEvent.setup();
    await account("Op Checking", "ASSET", "root_asset");
    const { App, render, waitFor } = await freshApp();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await goTo(user, "Accounts");
    await user.click(await screen.findByRole("button", { name: "Op Checking" }));
    await screen.findByRole("heading", { level: 1, name: "Op Checking" });
    const from = () => screen.getByLabelText("From date") as HTMLInputElement;
    expect(from().value).toBe("2026-06-01");

    // Leave the tab, let the month turn, come back.
    vi.setSystemTime(new Date(2026, 6, 2, 9, 0, 0));
    await goTo(user, "Accounts");
    await user.click(screen.getByRole("tab", { name: "Op Checking" }));
    await waitFor(() => expect(from().value).toBe("2026-07-01"));
  });

  it("returns to date order when the register shows another account (B24)", async () => {
    const user = userEvent.setup();
    const one = await account("Check One", "ASSET", "root_asset");
    const two = await account("Check Two", "ASSET", "root_asset");
    const food = await account("Food", "EXPENSE", "root_expense");
    for (const [date, cents, number] of [
      ["2026-06-01", 1000, "30"],
      ["2026-06-02", 2000, "10"],
      ["2026-06-03", 3000, "20"],
    ] as const) {
      await repos.ledger.insertTransaction({
        date,
        payee_id: null,
        check_number: number,
        splits: [
          { account_id: food, amount_cents: cents },
          { account_id: one, amount_cents: -cents },
        ],
      });
    }
    await txn("2026-06-04", food, two, 400);
    const view = render(<RegisterPage repos={repos} initialAccountId={one} />);
    await screen.findByRole("grid", { name: "Register" });
    const order = () =>
      [...document.querySelectorAll("tbody tr[data-transaction-id][aria-rowindex]")].map(
        (r) => r.querySelector("td:nth-child(2)")?.textContent ?? "",
      );
    await waitFor(() => expect(order().length).toBe(3));
    const byDate = order();
    await user.click(screen.getByRole("button", { name: /Check #/ }));
    const sorted = order();
    expect(sorted).not.toEqual(byDate);

    view.rerender(<RegisterPage repos={repos} initialAccountId={two} />);
    await waitFor(() => expect(order().length).toBe(1));
    view.rerender(<RegisterPage repos={repos} initialAccountId={one} />);
    await waitFor(() => expect(order().length).toBe(3));
    expect(order()).toEqual(byDate);
  });
});

describe("business reports shown again after a change in a register tab", () => {
  it("reads the book again, so the figures leave out the excluded transaction", async () => {
    const user = userEvent.setup();
    const bank = await account("Op Checking", "ASSET", "root_asset");
    const supplies = await account("Supplies", "EXPENSE", "root_expense");
    const biz = (await createBusiness(repos, { name: "Acme Studio" })).id;
    await repos.businessFinance.setBusinessAccounts(biz, [bank]);
    await txn("2026-06-01", supplies, bank, 8000);
    const excluded = await txn("2026-06-02", supplies, bank, 12000);
    const { App, render, waitFor } = await freshApp();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await goTo(user, "Accounts");
    await user.click(await screen.findByRole("button", { name: "Op Checking" }));
    await screen.findByRole("heading", { level: 1, name: "Op Checking" });
    await goTo(user, "Business Reports");
    const figures = () => screen.getByLabelText("Profit and loss figures").textContent;
    await waitFor(() => expect(figures()).toContain("$200.00"));
    // Revenue is empty for now; an invoice is paid while the register is shown.
    await user.click(screen.getByRole("tab", { name: "Revenue" }));
    await screen.findByText("No revenue for this year");

    await user.click(screen.getByRole("tab", { name: "Op Checking" }));
    await setTransactionBusiness(repos, excluded, "none");
    await t.db.execute("INSERT INTO customers (id, business_id, name) VALUES (1, ?, 'Client')", [
      biz,
    ]);
    await t.db.execute(
      `INSERT INTO invoices (id, business_id, customer_id, kind, status, number, issue_date, total_cents, tax_cents, credits_invoice_id)
       VALUES (1, ?, 1, 'invoice', 'sent', 'X1', '2026-06-05', 30000, 0, NULL)`,
      [biz],
    );
    await user.click(screen.getByRole("tab", { name: "Business Reports" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("table", { name: "Revenue" })).getByText("2026-06"),
      ).toBeTruthy(),
    );
    await user.click(screen.getByRole("tab", { name: "Profit & loss" }));
    await waitFor(() => expect(figures()).toContain("$80.00"));
    expect(figures()).not.toContain("$200.00");
  });
});
