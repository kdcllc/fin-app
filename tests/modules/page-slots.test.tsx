// @vitest-environment jsdom
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as core from "../../src/core";
import {
  archiveBusiness,
  createBusiness,
  createCustomer,
  createDraft,
  issueInvoice,
  postTransaction,
  setDepositAccounts,
  type Business,
  type LedgerAccount,
  type Repositories,
  type Transaction,
} from "../../src/core";
import { ToolbarButton } from "../../src/components";
import type { AppModule, ModuleSlotProps, RegisterActionProps } from "../../src/modules/types";
import { setModuleInstalled } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const slots = vi.hoisted(() => ({ modules: null as readonly AppModule[] | null }));

vi.mock("../../src/modules/built-in", async () => {
  const actual = await vi.importActual<typeof import("../../src/modules/built-in")>(
    "../../src/modules/built-in",
  );
  return {
    get BUILT_IN_MODULES() {
      return slots.modules ?? actual.BUILT_IN_MODULES;
    },
  };
});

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

import { DashboardPage } from "../../src/pages/DashboardPage";
import { RegisterPage } from "../../src/pages/RegisterPage";
import { SettingsPage } from "../../src/pages/SettingsPage";
import type { AppSettings } from "../../src/settings";

type User = ReturnType<typeof userEvent.setup>;

let t: TestDb;
let repos: Repositories;

/**
 * A register opens on the current month. These tests use older dates, so this clicks "Show all
 * dates" as soon as that button is enabled, once per open register (`count` of them).
 */
let showAllEpoch = 0;
afterEach(() => {
  showAllEpoch += 1; // a waiter left over from one test must not click in the next
});

function showAllDatesSoon(count = 1) {
  const epoch = showAllEpoch;
  void waitFor(
    () => {
      if (epoch !== showAllEpoch) return;
      const enabled = screen
        .getAllByRole("button", { name: "Show all dates", hidden: true })
        .filter((b) => !(b as HTMLButtonElement).disabled);
      if (enabled.length < count) throw new Error("Show all dates is not ready");
      enabled.forEach((b) => fireEvent.click(b));
    },
    { timeout: 4000 },
  ).catch(() => {});
}

beforeEach(() => {
  t = openTestDb();
  repos = t.repos;
});

afterEach(() => {
  cleanup();
  slots.modules = null;
  vi.restoreAllMocks();
  t.close();
});

// ---- fake slots -----------------------------------------------------------------------

function fakeCard(label: string) {
  return function FakeCard({ onOpenPage }: ModuleSlotProps) {
    return (
      <section aria-label={label}>
        <button type="button" onClick={() => onOpenPage?.("somewhere")}>
          {label} link
        </button>
      </section>
    );
  };
}

function BrokenSlot(): never {
  throw new Error("slot exploded");
}

/**
 * A register action. `cleanup` follows the dialog rule (false on unmount); without it only the
 * page itself can clear the open state.
 */
function fakeAction(id: string, options: { cleanup: boolean }) {
  return function FakeAction({
    transactionId,
    refreshKey,
    onStart,
    onDialogOpenChange,
    onDone,
  }: RegisterActionProps) {
    const [open, setOpen] = useState(false);
    const [broken, setBroken] = useState(false);
    useEffect(() => {
      if (!open) return;
      onDialogOpenChange(true);
      if (!options.cleanup) return;
      return () => onDialogOpenChange(false);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);
    if (broken) throw new Error("action exploded");
    return (
      <>
        <ToolbarButton label={`Open ${id}`} onClick={() => setOpen(true)} />
        <ToolbarButton label={`Break ${id}`} onClick={() => setBroken(true)} />
        <ToolbarButton label={`Start ${id}`} onClick={onStart} />
        <ToolbarButton label={`Done ${id}`} onClick={() => onDone(`Done by ${id}`)} />
        <span data-testid={`${id}-props`}>{`tx:${transactionId} refresh:${refreshKey}`}</span>
        {open && (
          <div role="dialog" aria-label={`${id} dialog`}>
            <input aria-label={`${id} input`} />
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onDialogOpenChange(false);
              }}
            >
              Close {id}
            </button>
          </div>
        )}
      </>
    );
  };
}

function fakeModule(id: string, parts: Partial<AppModule> = {}): AppModule {
  return {
    id,
    navGroup: { label: id, after: "Books" },
    pages: [],
    ...parts,
  };
}

const COLUMNS_NEEDLE = { name: "Dashboard", level: 1 } as const;

// ---- dashboard --------------------------------------------------------------------------

describe("dashboard slots", () => {
  it("renders module cards in module order", async () => {
    slots.modules = [
      fakeModule("alpha", { dashboardCards: [{ id: "a1", component: fakeCard("Card A1") }] }),
      fakeModule("beta", {
        dashboardCards: [
          { id: "b1", component: fakeCard("Card B1") },
          { id: "b2", component: fakeCard("Card B2") },
        ],
      }),
    ];
    render(<DashboardPage repos={repos} />);
    const regions = await screen.findAllByRole("region", { name: /^Card / });
    expect(regions.map((r) => r.getAttribute("aria-label"))).toEqual([
      "Card A1",
      "Card B1",
      "Card B2",
    ]);
  });

  it("hands onOpenPage to the card", async () => {
    const user = userEvent.setup();
    const onOpenPage = vi.fn();
    slots.modules = [
      fakeModule("alpha", { dashboardCards: [{ id: "a1", component: fakeCard("Card A1") }] }),
    ];
    render(<DashboardPage repos={repos} onOpenPage={onOpenPage} />);
    await user.click(await screen.findByRole("button", { name: "Card A1 link" }));
    expect(onOpenPage).toHaveBeenCalledWith("somewhere");
  });

  it("names the module in an alert when a card throws, and keeps the core page", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    slots.modules = [
      fakeModule("brokenmod", { dashboardCards: [{ id: "x", component: BrokenSlot }] }),
      fakeModule("fine", { dashboardCards: [{ id: "f", component: fakeCard("Fine card") }] }),
    ];
    render(<DashboardPage repos={repos} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("brokenmod");
    expect(screen.getByRole("heading", COLUMNS_NEEDLE)).toBeTruthy();
    expect(screen.getByRole("region", { name: "Fine card" })).toBeTruthy();
  });
});

// ---- settings ---------------------------------------------------------------------------

function makeSettings(): AppSettings {
  return {
    bookPath: "/tmp/fin-app/fin-app.db",
    bookMode: "local",
    defaultYear: null,
    backups: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  };
}

describe("settings slots", () => {
  const tabs = () => screen.getByRole("tablist", { name: "Settings sections" });

  it("lists module sections after the core ones with their ids and landmarks", async () => {
    slots.modules = [
      fakeModule("alpha", {
        settingsSections: [
          { id: "settings-alpha", label: "Alpha", component: fakeCard("Alpha body") },
        ],
      }),
      fakeModule("beta", {
        settingsSections: [
          { id: "settings-beta", label: "Beta", component: fakeCard("Beta body") },
        ],
      }),
    ];
    const user = userEvent.setup();
    render(<SettingsPage settings={makeSettings()} onUpdate={async () => {}} repos={repos} />);
    await screen.findByRole("heading", { name: "Appearance", level: 2 });
    expect(
      within(tabs())
        .getAllByRole("tab")
        .map((a) => a.textContent),
    ).toEqual([
      "Appearance",
      "Backups",
      "Updates",
      "Shared book",
      "AI assistant",
      "GnuCash",
      "Security",
      "Modules",
      "Alpha",
      "Beta",
    ]);
    await user.click(within(tabs()).getByRole("tab", { name: "Beta" }));
    const section = screen.getByRole("region", { name: "Beta" });
    expect(section.id).toBe("settings-beta");
    expect(section.getAttribute("tabindex")).toBe("-1");
    expect(within(section).getByRole("region", { name: "Beta body" })).toBeTruthy();
  });

  it("opens a module section from its tab", async () => {
    const user = userEvent.setup();
    slots.modules = [
      fakeModule("alpha", {
        settingsSections: [
          { id: "settings-alpha", label: "Alpha", component: fakeCard("Alpha body") },
        ],
      }),
    ];
    render(<SettingsPage settings={makeSettings()} onUpdate={async () => {}} repos={repos} />);
    await user.click(await within(tabs()).findByRole("tab", { name: "Alpha" }));
    expect(screen.getByRole("tab", { name: "Alpha" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("region", { name: "Alpha body" })).toBeTruthy();
  });

  it("shows the Business section with no business, and keeps the core sections on a slot error", async () => {
    const user = userEvent.setup();
    const onOpenPage = vi.fn();
    for (const id of ["business", "investments", "data-brokers"]) {
      await setModuleInstalled(repos.bookSettings, id, true);
    }
    render(
      <SettingsPage
        settings={makeSettings()}
        onUpdate={async () => {}}
        repos={repos}
        onOpenPage={onOpenPage}
      />,
    );
    await waitFor(() =>
      expect(
        within(screen.getByRole("tablist"))
          .getAllByRole("tab")
          .slice(-4)
          .map((tab) => tab.textContent),
      ).toEqual(["Business", "Investments", "Retirement", "Data brokers"]),
    );
    await user.click(screen.getByRole("tab", { name: "Business" }));
    expect(await screen.findByText("Invoicing is off until you add a business.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Set up your business" }));
    expect(onOpenPage).toHaveBeenCalledWith("business-settings");
  });

  it("names the module in an alert when a section throws, and keeps the core sections", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    slots.modules = [
      fakeModule("brokenmod", {
        settingsSections: [{ id: "settings-x", label: "Broken", component: BrokenSlot }],
      }),
    ];
    render(<SettingsPage settings={makeSettings()} onUpdate={async () => {}} repos={repos} />);
    await userEvent.setup().click(await screen.findByRole("tab", { name: "Broken" }));
    expect((await screen.findByRole("alert")).textContent).toContain("brokenmod");
    await userEvent.setup().click(screen.getByRole("tab", { name: "Appearance" }));
    expect(screen.getByRole("heading", { name: "Appearance", level: 2 })).toBeTruthy();
  });
});

// ---- register ---------------------------------------------------------------------------

let checking: LedgerAccount;
let savings: LedgerAccount;
let sales: LedgerAccount;
let supplies: LedgerAccount;

async function sys(role: "root_asset" | "root_income" | "root_expense") {
  const account = await repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

async function seedAccounts() {
  checking = await repos.ledger.insertAccount({
    name: "Business Checking",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  savings = await repos.ledger.insertAccount({
    name: "Savings",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  sales = await repos.ledger.insertAccount({
    name: "Sales",
    type: "INCOME",
    parent_id: (await sys("root_income")).id,
  });
  supplies = await repos.ledger.insertAccount({
    name: "Supplies",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
}

function post(date: string, from: LedgerAccount, to: LedgerAccount, cents: number) {
  return postTransaction(repos.ledger, {
    date,
    memo: `${from.name}-${date}`,
    splits: [
      { account_id: from.id, amount_cents: cents },
      { account_id: to.id, amount_cents: -cents },
    ],
  });
}

const toolbar = () => screen.getByRole("toolbar", { name: "Register actions" });
const tbButton = (name: string) =>
  within(toolbar()).getByRole("button", { name }) as HTMLButtonElement;
const splitButton = () => tbButton("Split");

async function selectRow(user: User, tx: Transaction) {
  await screen.findByTestId(`balance-${tx.id}`);
  const row = document.querySelector(`tr[data-transaction-id="${tx.id}"]`) as HTMLElement;
  await user.click(within(row).getByText(tx.date));
}

describe("register slots", () => {
  beforeEach(seedAccounts);

  it("renders actions in module order between Reconcile and Enter", async () => {
    slots.modules = [
      fakeModule("alpha", {
        registerActions: [{ id: "a", component: fakeAction("a", { cleanup: true }) }],
      }),
      fakeModule("beta", {
        registerActions: [{ id: "b", component: fakeAction("b", { cleanup: true }) }],
      }),
    ];
    render(<RegisterPage repos={repos} initialAccountId={checking.id} />);
    showAllDatesSoon();
    await screen.findByRole("toolbar", { name: "Register actions" });
    const labels = within(toolbar())
      .getAllByRole("button")
      .map((b) => b.textContent);
    const reconcile = labels.indexOf("Reconcile");
    expect(labels.slice(reconcile + 1, reconcile + 9)).toEqual([
      "Open a",
      "Break a",
      "Start a",
      "Done a",
      "Open b",
      "Break b",
      "Start b",
      "Done b",
    ]);
    expect(labels[reconcile + 9]).toBe("Enter");
  });

  it("passes the selected transaction id (null off screen) and a growing refresh key", async () => {
    const user = userEvent.setup();
    const tx = await post("2026-01-05", supplies, checking, 1500);
    slots.modules = [
      fakeModule("alpha", {
        registerActions: [{ id: "a", component: fakeAction("a", { cleanup: true }) }],
      }),
    ];
    render(<RegisterPage repos={repos} initialAccountId={checking.id} />);
    showAllDatesSoon();
    const props = await screen.findByTestId("a-props");
    expect(props.textContent).toMatch(/^tx:null /);
    await selectRow(user, tx);
    await waitFor(() => expect(props.textContent).toMatch(new RegExp(`^tx:${tx.id} `)));
    // Filter the row off screen: the selection stays, but the action gets null.
    fireEvent.change(screen.getByLabelText("From date"), { target: { value: "2026-02-01" } });
    await waitFor(() => expect(screen.queryByTestId(`balance-${tx.id}`)).toBeNull());
    await waitFor(() => expect(props.textContent).toMatch(/^tx:null /));
    fireEvent.change(screen.getByLabelText("From date"), { target: { value: "" } });
    await screen.findByTestId(`balance-${tx.id}`);
    const before = Number(/refresh:(\d+)/.exec(props.textContent ?? "")?.[1]);
    await user.click(tbButton("Done a"));
    await waitFor(() =>
      expect(Number(/refresh:(\d+)/.exec(props.textContent ?? "")?.[1])).toBeGreaterThan(before),
    );
    expect(await screen.findByText("Done by a")).toBeTruthy();
  });

  it("onStart clears the messages and onDone shows its message", async () => {
    const user = userEvent.setup();
    slots.modules = [
      fakeModule("alpha", {
        registerActions: [{ id: "a", component: fakeAction("a", { cleanup: true }) }],
      }),
    ];
    render(<RegisterPage repos={repos} initialAccountId={checking.id} />);
    showAllDatesSoon();
    await screen.findByTestId("a-props");
    await user.click(tbButton("Done a"));
    expect(await screen.findByText("Done by a")).toBeTruthy();
    await user.click(tbButton("Start a"));
    expect(screen.queryByText("Done by a")).toBeNull();
  });

  it("counts any open action dialog in dialogOpen, per action", async () => {
    const user = userEvent.setup();
    slots.modules = [
      fakeModule("alpha", {
        registerActions: [{ id: "a", component: fakeAction("a", { cleanup: true }) }],
      }),
      fakeModule("beta", {
        registerActions: [{ id: "b", component: fakeAction("b", { cleanup: true }) }],
      }),
    ];
    render(<RegisterPage repos={repos} initialAccountId={checking.id} />);
    showAllDatesSoon();
    await screen.findByTestId("a-props");
    expect(splitButton().disabled).toBe(false);
    await user.click(tbButton("Open a"));
    await user.click(tbButton("Open b"));
    expect(splitButton().disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Close a" }));
    // b is still open: closing a must not clear b's state.
    expect(splitButton().disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "Close b" }));
    expect(splitButton().disabled).toBe(false);
  });

  it("closes open action dialogs when the register switches account; Split and Cancel work after", async () => {
    const user = userEvent.setup();
    slots.modules = [
      fakeModule("alpha", {
        registerActions: [{ id: "a", component: fakeAction("a", { cleanup: true }) }],
      }),
      fakeModule("beta", {
        registerActions: [{ id: "b", component: fakeAction("b", { cleanup: false }) }],
      }),
    ];
    const view = render(<RegisterPage repos={repos} initialAccountId={checking.id} />);
    showAllDatesSoon();
    await screen.findByTestId("a-props");
    await user.click(tbButton("Open a"));
    await user.click(tbButton("Open b"));
    expect(splitButton().disabled).toBe(true);

    view.rerender(<RegisterPage repos={repos} initialAccountId={savings.id} />);
    showAllDatesSoon();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "a dialog" })).toBeNull());
    expect(screen.queryByRole("dialog", { name: "b dialog" })).toBeNull();
    expect(splitButton().disabled).toBe(false);
    await user.click(splitButton());
    expect(await screen.findByLabelText("New split 1 memo")).toBeTruthy();
    await user.click(tbButton("Cancel"));
    await waitFor(() => expect(screen.queryByLabelText("New split 1 memo")).toBeNull());
  });

  it("clears an action's open state when its slot throws; Split and Cancel work after", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const user = userEvent.setup();
    slots.modules = [
      fakeModule("brokenmod", {
        registerActions: [{ id: "a", component: fakeAction("a", { cleanup: false }) }],
      }),
    ];
    render(<RegisterPage repos={repos} initialAccountId={checking.id} />);
    showAllDatesSoon();
    await screen.findByTestId("a-props");
    await user.click(tbButton("Open a"));
    expect(splitButton().disabled).toBe(true);
    await user.click(tbButton("Break a"));
    expect((await screen.findByRole("alert")).textContent).toContain("brokenmod");
    expect(splitButton().disabled).toBe(false);
    await user.click(splitButton());
    expect(await screen.findByLabelText("New split 1 memo")).toBeTruthy();
    await user.click(tbButton("Cancel"));
    await waitFor(() => expect(screen.queryByLabelText("New split 1 memo")).toBeNull());
    expect(tbButton("Add transaction")).toBeTruthy();
  });

  it("shows neither business button with no business at all", async () => {
    render(<RegisterPage repos={repos} initialAccountId={checking.id} />);
    showAllDatesSoon();
    await screen.findByRole("toolbar", { name: "Register actions" });
    await waitFor(() => expect(tbButton("Add transaction")).toBeTruthy());
    // Let the business lookups settle before checking that nothing appeared.
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("button", { name: "Apply to invoices" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Business…" })).toBeNull();
  });

  it("shows both once a business exists, even an archived one", async () => {
    const archived = await createBusiness(repos, { name: "Old Shop", payment_terms_days: 30 });
    await archiveBusiness(repos, archived.id, true);
    render(<RegisterPage repos={repos} initialAccountId={checking.id} />);
    showAllDatesSoon();
    const apply = await screen.findByRole("button", { name: "Apply to invoices" });
    expect((apply as HTMLButtonElement).title).toBe(
      "Select a deposit into a business deposit account",
    );
    expect(await screen.findByRole("button", { name: "Business…" })).toBeTruthy();
  });
});

// ---- real Business action on the register -----------------------------------------------

describe("register with the Business action", () => {
  let biz: Business;
  let dep: Transaction;

  beforeEach(async () => {
    await seedAccounts();
    biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
    const customer = await createCustomer(repos, { business_id: biz.id, name: "Alpha Co" });
    await setDepositAccounts(repos, biz.id, [checking.id]);
    const d = await createDraft(repos, {
      business_id: biz.id,
      customer_id: customer.id,
      lines: [
        { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: 10000 },
      ],
    });
    await issueInvoice(repos, d.id, { issueDate: "2026-01-05" });
    dep = await post("2026-01-20", checking, sales, 10000);
  });

  const applyTabStops = () =>
    Array.from(toolbar().querySelectorAll<HTMLElement>("[data-toolbar-item]"))
      .filter((el) => el.tabIndex === 0 && !(el as HTMLButtonElement).disabled)
      .map((el) => el.textContent);

  it("keeps the arrowed toolbar button the only tab stop as Apply to invoices enables and disables", async () => {
    const user = userEvent.setup();
    const actual = core.findDepositContexts;
    let gate: Promise<void> = Promise.resolve();
    vi.spyOn(core, "findDepositContexts").mockImplementation(async (r, id) => {
      await gate;
      return actual(r, id);
    });
    render(<RegisterPage repos={repos} initialAccountId={checking.id} />);
    showAllDatesSoon();
    await screen.findByTestId(`balance-${dep.id}`);

    let release!: () => void;
    gate = new Promise<void>((resolve) => (release = resolve));
    await selectRow(user, dep);
    expect(tbButton("Apply to invoices").disabled).toBe(true);

    // Tab in from the date filter, then arrow to the next toolbar button.
    (screen.getByLabelText("To date") as HTMLElement).focus();
    await user.tab();
    expect(document.activeElement).toBe(tbButton("Add transaction"));
    await user.keyboard("{ArrowRight}");
    const arrowed = tbButton("Edit");
    expect(document.activeElement).toBe(arrowed);

    // The lookup settles: Apply to invoices enables and must not take over the tab stop.
    await act(async () => release());
    await waitFor(() => expect(tbButton("Apply to invoices").disabled).toBe(false));
    expect(applyTabStops()).toEqual(["Edit"]);
  });

  it("moves the tab stop to the first enabled button when Apply to invoices disables after a reload", async () => {
    const user = userEvent.setup();
    const actual = core.findDepositContexts;
    let gate: Promise<void> = Promise.resolve();
    vi.spyOn(core, "findDepositContexts").mockImplementation(async (r, id) => {
      await gate;
      return actual(r, id);
    });
    render(<RegisterPage repos={repos} initialAccountId={checking.id} />);
    showAllDatesSoon();
    await selectRow(user, dep);
    await waitFor(() => expect(tbButton("Apply to invoices").disabled).toBe(false));
    await user.click(tbButton("Apply to invoices"));
    const dialog = await screen.findByRole("dialog", { name: "Link deposit to invoices" });
    await user.click(await within(dialog).findByRole("checkbox"));

    // The link completes and the register reloads, but the deposit lookup stays pending.
    let release!: () => void;
    gate = new Promise<void>((resolve) => (release = resolve));
    await user.click(within(dialog).getByRole("button", { name: "Link deposit" }));
    expect(await screen.findByText("Deposit applied to 1 invoice(s).")).toBeTruthy();
    await screen.findByTestId(`balance-${dep.id}`);
    expect(tbButton("Apply to invoices").disabled).toBe(false);
    expect(applyTabStops()).toEqual(["Apply to invoices"]);

    // The lookup settles: the deposit is fully applied, Apply disables, the stop moves on.
    await act(async () => release());
    await waitFor(() => expect(tbButton("Apply to invoices").disabled).toBe(true));
    await waitFor(() => expect(applyTabStops()).toEqual(["Add transaction"]));
  });

  it("does not run register shortcuts from inside the action dialog", async () => {
    const user = userEvent.setup();
    render(<RegisterPage repos={repos} initialAccountId={checking.id} />);
    showAllDatesSoon();
    await selectRow(user, dep);
    await waitFor(() => expect(tbButton("Apply to invoices").disabled).toBe(false));
    await user.click(tbButton("Apply to invoices"));
    const dialog = await screen.findByRole("dialog", { name: "Link deposit to invoices" });
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    cancel.focus();
    const memo = screen.getByLabelText("New memo") as HTMLInputElement;
    await user.keyboard("{Control>}d{/Control}");
    expect(memo.value).toBe("");
    expect(splitButton().disabled).toBe(true);
    expect(screen.getByRole("dialog", { name: "Link deposit to invoices" })).toBeTruthy();
  });
});
