// @vitest-environment jsdom
/**
 * Regression guards for the high-impact fix classes from the task 05-11
 * audits (`_memory/work/goals/ui-polish-window-entities-archive/audit/`).
 * Each test names the findings row it guards as `NN#row`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "../support/typed-mock";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../../src/settings";
import { stageChangeSet } from "../../src/core";
import {
  ConfirmDialog,
  DataTable,
  Field,
  Spinner,
  TextInput,
  ToastRegion,
} from "../../src/components";
import type { DataTableColumn } from "../../src/components";
import { AccountsPage } from "../../src/pages/AccountsPage";
import { EntityManagementPage } from "../../src/pages/EntityManagementPage";
import { ProposalsPage } from "../../src/pages/ProposalsPage";
import { FirstRun } from "../../src/FirstRun";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;

const openBookMock = mockTaking<[string]>()(async () => ({ db: t.db, repos: t.repos }));
const settingsValue: AppSettings = {
  bookPath: "/tmp/fin-app/fin-app.db",
  bookMode: "local",
  lastSharedPath: null,
  defaultYear: null,
  backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
};

vi.mock("echarts", () => ({
  init: vi.fn(() => ({
    setOption: vi.fn(),
    dispose: vi.fn(),
    resize: vi.fn(),
    getDataURL: vi.fn(() => "data:image/png;base64,AA=="),
  })),
}));
vi.mock("../../src/book", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/book")>()),
  openBook: (path: string) => openBookMock(path),
}));
vi.mock("../../src/backup", () => ({
  runScheduledBackupIfDue: vi.fn(async () => ({ status: "skipped", reason: "disabled" })),
}));
vi.mock("../../src/updater", () => ({
  checkForUpdate: vi.fn(async () => ({ status: "up-to-date" })),
}));
vi.mock("../../src/settings", () => ({
  loadSettings: vi.fn(async () => ({ ...settingsValue })),
  updateSettings: vi.fn(async (patch: Partial<AppSettings>) => ({ ...settingsValue, ...patch })),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: async () => "/home/test/.config/fin-app/",
  join: async (a: string, b: string) => `${a}/${b}`,
}));

import App from "../../src/App";

beforeEach(async () => {
  window.localStorage.clear();
  t = openTestDb();
  const ledger = t.repos.ledger;
  const asset = (await ledger.getSystemAccount("root_asset"))!;
  await ledger.insertAccount({
    name: "Checking",
    type: "ASSET",
    subtype: "bank",
    parent_id: asset.id,
  });
  await ledger.insertAccount({
    name: "Savings",
    type: "ASSET",
    subtype: "savings",
    parent_id: asset.id,
  });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  t.close();
  vi.restoreAllMocks();
});

/** Accessible name of a form control: label[for], wrapping label, aria-label or aria-labelledby. */
function controlName(el: HTMLElement): string {
  const aria = el.getAttribute("aria-label")?.trim();
  if (aria) return aria;
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ")
      .trim();
    if (text) return text;
  }
  const labels = (el as HTMLInputElement).labels;
  return labels
    ? Array.from(labels)
        .map((l) => l.textContent ?? "")
        .join(" ")
        .trim()
    : "";
}

function unlabelledControls(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLElement>("input, select, textarea"))
    .filter((el) => !["hidden", "checkbox", "radio"].includes((el as HTMLInputElement).type))
    .filter((el) => controlName(el) === "")
    .map((el) => el.outerHTML.slice(0, 80));
}

function unnamedButtons(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll<HTMLElement>("button"))
    .filter((el) => (el.textContent ?? "").trim() === "" && controlName(el) === "")
    .map((el) => el.outerHTML.slice(0, 80));
}

describe("component fix classes", () => {
  it("05#20: the default Spinner label ends with an ellipsis", () => {
    render(<Spinner />);
    expect(screen.getByText(/Loading/).textContent).toBe("Loading…");
  });

  it("11b#1 / 10#18: a Field error is announced with role=alert and linked to its control", () => {
    render(
      <Field label="From" error="From must not be after To">
        <TextInput />
      </Field>,
    );
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("From must not be after To");
    const input = screen.getByLabelText("From");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toContain(alert.id);
  });

  it("05#10: ConfirmDialog associates its message via aria-describedby", () => {
    render(
      <ConfirmDialog
        open
        title="Delete thing?"
        message="This cannot be undone."
        confirmLabel="Delete"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    const dialog = document.querySelector("dialog")!;
    const describedBy = dialog.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toBe("This cannot be undone.");
    expect(dialog.getAttribute("aria-labelledby")).toBeTruthy();
  });

  it("05#11: sortable DataTable headers expose aria-sort and a keyboard-operable button", async () => {
    interface R {
      n: string;
    }
    const columns: Array<DataTableColumn<R>> = [
      { id: "n", header: "Name", cell: (r) => r.n, sortValue: (r) => r.n },
      { id: "x", header: "Static", cell: () => "-" },
    ];
    const user = userEvent.setup();
    render(
      <DataTable
        aria-label="Things"
        columns={columns}
        rows={[{ n: "b" }, { n: "a" }]}
        getRowId={(r) => r.n}
      />,
    );
    const name = screen.getByRole("columnheader", { name: /Name/ });
    expect(name.getAttribute("aria-sort")).toBe("none");
    expect(screen.getByRole("columnheader", { name: /Static/ }).hasAttribute("aria-sort")).toBe(
      false,
    );
    const button = within(name).getByRole("button");
    button.focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("columnheader", { name: /Name/ }).getAttribute("aria-sort")).toBe(
      "ascending",
    );
  });
});

describe("page fix classes", () => {
  it("07#2: Accounts column headers are sortable buttons with aria-sort", async () => {
    render(<AccountsPage repos={t.repos} onOpenRegister={vi.fn()} />);
    await screen.findByRole("button", { name: "Checking" });
    const header = screen.getByRole("columnheader", { name: /Account/ });
    expect(header.getAttribute("aria-sort")).toBe("none");
    const user = userEvent.setup();
    await user.click(within(header).getByRole("button"));
    expect(screen.getByRole("columnheader", { name: /Account/ }).getAttribute("aria-sort")).toBe(
      "ascending",
    );
  });

  it("08#1/#2: entity search is labelled, type=search, and its count is a polite live region", async () => {
    const view = render(<EntityManagementPage repos={t.repos} />);
    await screen.findByRole("heading", { level: 1, name: "Manage Entities" });
    const search = await screen.findByLabelText("Search payees");
    expect(search.getAttribute("type")).toBe("search");
    expect(search.getAttribute("autocomplete")).toBe("off");
    const live = view.container.querySelector(".entity-search__count")!;
    expect(live.getAttribute("aria-live")).toBe("polite");
    expect(live.textContent).toMatch(/^\d+ of \d+$/);
  });

  it("08#1 (class): inputs have labels and buttons have names on Accounts and Entities", async () => {
    const accounts = render(<AccountsPage repos={t.repos} onOpenRegister={vi.fn()} />);
    await screen.findByRole("button", { name: "Checking" });
    expect(unlabelledControls(accounts.container)).toEqual([]);
    expect(unnamedButtons(accounts.container)).toEqual([]);
    cleanup();

    const entities = render(<EntityManagementPage repos={t.repos} />);
    await screen.findByLabelText("Search payees");
    expect(unlabelledControls(entities.container)).toEqual([]);
    expect(unnamedButtons(entities.container)).toEqual([]);
  });

  it("08#1 (class, seeded): every Entities tab's details actions have names", async () => {
    const checking = await t.repos.accounts.insert({ name: "Everyday", kind: "checking" });
    const groceries = await t.repos.categories.insert({ name: "Groceries" });
    await t.repos.payees.insert({
      name: "Corner Shop",
      default_account_id: checking.id,
      default_category_id: groceries.id,
    });
    const user = userEvent.setup();
    const view = render(<EntityManagementPage repos={t.repos} />);
    // Seeded entities have no transactions this year; list them via the toggle.
    await user.click(
      await screen.findByRole("checkbox", { name: "Show entities without activity" }),
    );
    await screen.findByRole("option", { name: "Corner Shop" });
    for (const [tab, rowName] of [
      ["Payees", "Corner Shop"],
      ["Accounts", "Everyday"],
      ["Categories", "Groceries"],
    ] as const) {
      await user.click(screen.getByRole("tab", { name: tab }));
      const list = await screen.findByRole("listbox", { name: tab });
      const row = within(list).getByRole("option", { name: rowName });
      await user.click(row);
      // The details really render actions, and none of the buttons is unnamed.
      const details = await screen.findByRole("complementary", {
        name: `${rowName} transactions`,
      });
      expect(within(details).getAllByRole("button").length).toBeGreaterThan(0);
      expect(unnamedButtons(view.container)).toEqual([]);
      expect(unlabelledControls(view.container)).toEqual([]);
    }
  });

  it("10#15 / 10#19: Proposals status live region is mounted empty first; Reject set needs confirmation", async () => {
    const ledger = t.repos.ledger;
    const asset = (await ledger.getSystemAccount("root_asset"))!;
    const expense = (await ledger.getSystemAccount("root_expense"))!;
    const bank = await ledger.insertAccount({ name: "Bank", type: "ASSET", parent_id: asset.id });
    const food = await ledger.insertAccount({
      name: "Food",
      type: "EXPENSE",
      parent_id: expense.id,
    });
    const tx = await ledger.insertTransaction({
      date: "2026-01-05",
      memo: "one",
      splits: [
        { account_id: bank.id, amount_cents: -500 },
        { account_id: food.id, amount_cents: 500 },
      ],
    });
    await stageChangeSet(t.repos, {
      title: "Tidy memos",
      origin: "agent",
      conversation_id: null,
      items: [
        {
          kind: "edit_transaction_memo",
          transaction_id: tx.id,
          split_index: null,
          account_id: null,
          before: { memo: "one" },
          after: { memo: "ONE" },
        },
      ],
    });
    const user = userEvent.setup();
    const view = render(
      <ToastRegion>
        <ProposalsPage repos={t.repos} focusChangeSetId={null} />
      </ToastRegion>,
    );
    // the live region exists in the very first render, before any content loads
    const regions = () => [...view.container.querySelectorAll('[aria-live="polite"]')];
    expect(regions()).toHaveLength(1);
    const [live] = regions();
    expect(live.textContent).toBe("");
    await screen.findByRole("table", { name: "Proposals" });
    expect(regions()).toHaveLength(1);
    expect(regions()[0]).toBe(live);
    expect(live.textContent).toBe("");

    await user.click(within(view.container).getByRole("button", { name: "Reject set" }));
    expect(await screen.findByText("Reject this set?")).toBeTruthy();
    // nothing rejected yet: the set is still staged
    expect(within(view.container).getByRole("heading", { name: "Tidy memos" })).toBeTruthy();
    expect(unnamedButtons(view.container)).toEqual([]);

    // the message is announced by the element that was there from the start
    await user.click(screen.getByRole("button", { name: "Confirm reject" }));
    await within(live as HTMLElement).findByText("Rejected “Tidy memos”");
    expect(live.isConnected).toBe(true);
    expect(unnamedButtons(view.container)).toEqual([]);
  });

  it("11#7: FirstRun renders a main landmark", () => {
    render(<FirstRun onChoose={vi.fn(async () => {})} />);
    expect(screen.getByRole("main")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Welcome to fin-app" })).toBeTruthy();
  });

  it("11#1/#2: the shell has a skip link targeting a focusable main landmark", async () => {
    const user = userEvent.setup();
    render(<App />);
    const skip = await screen.findByRole("link", { name: "Skip to main content" });
    expect(skip.getAttribute("href")).toBe("#main-content");
    const main = screen.getByRole("main");
    expect(main.id).toBe("main-content");
    expect(main.getAttribute("tabindex")).toBe("-1");
    await user.click(skip);
    await waitFor(() => expect(document.activeElement).toBe(main));
  });
});
