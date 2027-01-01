// @vitest-environment jsdom
/**
 * The Search page over a small invented book (CLAUDE.md rule 6: every name, date and amount here
 * is made up), plus the Ctrl+F flow through the real App shell. Amounts are integer cents.
 */
import { useMemo, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "./support/typed-mock";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AccountChangesContext } from "../src/account-changes";
import {
  postTransaction,
  type LedgerAccount,
  type Repositories,
  type SearchCandidateRow,
} from "../src/core";
import { SearchPage } from "../src/pages/SearchPage";
import type { AppSettings } from "../src/settings";
import { openTestDb, type TestDb } from "./support/test-db";

// ---- App shell mocks (only Tauri bridges and outside services) --------------------------------

let persistedSettings: AppSettings;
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

// ---- the invented book -------------------------------------------------------------------------

interface Book {
  checking: number;
  savings: number;
  dining: number;
  oldCard: number;
  deposit: number;
  transfer: number;
  split: number;
  cafe: number;
  empty: number;
}

let t: TestDb;
let b: Book;

async function root(role: "root_asset" | "root_income" | "root_expense"): Promise<LedgerAccount> {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

async function buildBook(): Promise<Book> {
  const { ledger, payees } = t.repos;
  const [assets, income, expenses] = await Promise.all([
    root("root_asset"),
    root("root_income"),
    root("root_expense"),
  ]);
  const add = (name: string, type: "ASSET" | "INCOME" | "EXPENSE", parent: number) =>
    ledger.insertAccount({
      name,
      type,
      parent_id: parent,
      ...(type === "ASSET" ? { subtype: "bank" as const } : {}),
    });
  const checking = await add("Maple Checking", "ASSET", assets.id);
  const savings = await add("Rainy Day Savings", "ASSET", assets.id);
  const oldCard = await add("Old Teal Account", "ASSET", assets.id);
  const wages = await add("Salary", "INCOME", income.id);
  const dining = await add("Dining Out", "EXPENSE", expenses.id);
  const garden = await add("Garden", "EXPENSE", expenses.id);
  const pets = await add("Pets", "EXPENSE", expenses.id);
  await ledger.updateAccount(oldCard.id, { archived: true });

  const payroll = await payees.insert({ name: "Quillfeather Payroll" });
  const nursery = await payees.insert({ name: "Sprout Nursery" });
  const bistro = await payees.insert({ name: "Bistro Ondine" });

  const deposit = await postTransaction(ledger, {
    date: "2026-02-03",
    payee_id: payroll.id,
    memo: "February wages",
    splits: [
      { account_id: checking.id, amount_cents: 312_500, reconcile_state: "y" },
      { account_id: wages.id, amount_cents: -312_500 },
    ],
  });
  const transfer = await postTransaction(ledger, {
    date: "2026-02-08",
    memo: "Top up rainy day",
    splits: [
      { account_id: checking.id, amount_cents: -40_000, reconcile_state: "c" },
      { account_id: savings.id, amount_cents: 40_000 },
    ],
  });
  const split = await postTransaction(ledger, {
    date: "2026-02-14",
    payee_id: nursery.id,
    check_number: "7731",
    splits: [
      { account_id: checking.id, amount_cents: -9_300 },
      { account_id: garden.id, amount_cents: 6_100, memo: "tulip bulbs" },
      { account_id: pets.id, amount_cents: 3_200, memo: "bird seed" },
    ],
  });
  const cafe = await postTransaction(ledger, {
    date: "2026-02-20",
    payee_id: bistro.id,
    splits: [
      { account_id: checking.id, amount_cents: -2_745, reconcile_state: "c" },
      { account_id: dining.id, amount_cents: 2_745 },
    ],
  });
  const empty = await t.db.execute(
    "INSERT INTO transactions (date, memo) VALUES ('2026-01-02', 'Lonely placeholder note')",
  );
  return {
    checking: checking.id,
    savings: savings.id,
    dining: dining.id,
    oldCard: oldCard.id,
    deposit: deposit.id,
    transfer: transfer.id,
    split: split.id,
    cafe: cafe.id,
    empty: empty.lastInsertId,
  };
}

// ---- helpers -----------------------------------------------------------------------------------

/** Wraps the page in an account-change context, as the shell does; the button stands for another page. */
function Harness({
  repos,
  onOpenRegister,
}: {
  repos: Repositories;
  onOpenRegister: (accountId: number, transactionId: number) => void;
}) {
  const [version, setVersion] = useState(0);
  const value = useMemo(() => ({ version, notify: () => setVersion((n) => n + 1) }), [version]);
  return (
    <AccountChangesContext.Provider value={value}>
      <button type="button" onClick={() => setVersion((n) => n + 1)}>
        Change elsewhere
      </button>
      <SearchPage repos={repos} onOpenRegister={onOpenRegister} />
    </AccountChangesContext.Provider>
  );
}

const searchBox = () => screen.getByRole("searchbox", { name: "Search transactions" });
const table = () => screen.getByRole("table", { name: "Search results" });
const bodyRows = () => within(table()).getAllByRole("row").slice(1);
function countLine(): HTMLElement {
  const line = document.querySelector<HTMLElement>(".search-results__count");
  if (line === null) throw new Error("no count line");
  return line;
}

function setText(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

async function search(text: string) {
  setText("Search transactions", text);
  await waitFor(() => expect(table()).toBeTruthy());
}

function candidate(id: number, overrides: Partial<SearchCandidateRow> = {}): SearchCandidateRow {
  return {
    transaction_id: id,
    date: "2026-03-01",
    payee_id: null,
    payee_name: `Invented Payee ${id}`,
    memo: null,
    check_number: null,
    account_id: 1,
    account_name: "Invented Account",
    amount_cents: -100,
    reconcile_state: "n",
    other_count: 1,
    other_name: "Invented Category",
    split_memos: "",
    split_account_ids: "1",
    split_abs_amounts: "100",
    ...overrides,
  };
}

/** A copy of the test repos whose search repository is replaced. */
function withSearchRepo(listCandidates: Repositories["transactionSearch"]["listCandidates"]) {
  return {
    ...t.repos,
    transactionSearch: { listAccounts: async () => [], listCandidates },
  } as Repositories;
}

beforeEach(async () => {
  t = openTestDb();
  b = await buildBook();
});
afterEach(() => {
  cleanup();
  t.close();
});

// ---- the page ----------------------------------------------------------------------------------

describe("SearchPage", () => {
  it("shows the empty state, focuses the box and runs nothing before any criteria", async () => {
    const spy = vi.spyOn(t.repos.transactionSearch, "listCandidates");
    render(<Harness repos={t.repos} onOpenRegister={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 1, name: "Search" })).toBeTruthy();
    expect(screen.getByText("Find any transaction in your book.")).toBeTruthy();
    expect(document.activeElement).toBe(searchBox());
    expect(searchBox().getAttribute("placeholder")).toBe(
      "Payee, memo, check number, account or amount",
    );
    expect(screen.getByText("Type to search all your transactions.")).toBeTruthy();
    setText("Search transactions", "   ");
    await new Promise((r) => setTimeout(r, 350));
    expect(spy).not.toHaveBeenCalled();
    expect(screen.queryByRole("table", { name: "Search results" })).toBeNull();
  });

  it("renders results with the table, count line and filters (one jsdom render)", async () => {
    render(<Harness repos={t.repos} onOpenRegister={vi.fn()} />);
    await search("maple");
    expect(countLine().textContent).toBe("4 transactions");
    const headers = within(table())
      .getAllByRole("columnheader")
      .map((h) => h.textContent?.trim());
    expect(headers).toEqual([
      "Date",
      "Payee",
      "Account",
      "Category",
      "Memo",
      "Check #",
      "Amount",
      "R",
    ]);
    // Newest first.
    expect(bodyRows().map((r) => within(r).getAllByRole("cell")[0].textContent)).toEqual([
      "2026-02-20",
      "2026-02-14",
      "2026-02-08",
      "2026-02-03",
    ]);
    const filters = screen.getByRole("group", { name: "Search filters" });
    for (const name of ["Account or category", "Status"]) {
      expect(within(filters).getByRole("combobox", { name })).toBeTruthy();
    }
    for (const name of ["Amount from", "Amount to"]) {
      expect(within(filters).getByRole("textbox", { name })).toBeTruthy();
    }
    expect(within(filters).getByLabelText("From")).toBeTruthy();
    expect(within(filters).getByLabelText("To")).toBeTruthy();
    expect(within(filters).getByRole("checkbox", { name: "Show closed" })).toBeTruthy();
    expect(within(filters).getByRole("button", { name: "Clear" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open in register" })).toBeTruthy();
  });

  it("finds a deposit, a transfer and a split by text, and amounts", async () => {
    render(<Harness repos={t.repos} onOpenRegister={vi.fn()} />);
    await search("quillfeather");
    await waitFor(() => expect(countLine().textContent).toBe("1 transaction"));
    expect(within(bodyRows()[0]).getByText("Salary")).toBeTruthy();

    setText("Search transactions", "rainy");
    await waitFor(() => expect(within(table()).queryByText("Top up rainy day")).toBeTruthy());
    expect(bodyRows()).toHaveLength(1);

    setText("Search transactions", "bird seed");
    await waitFor(() => expect(within(table()).queryByText("Split (2)")).toBeTruthy());
    expect(within(bodyRows()[0]).getByText("7731")).toBeTruthy();
    expect(bodyRows()).toHaveLength(1);

    setText("Search transactions", "27.45");
    await waitFor(() => expect(within(table()).queryByText("Bistro Ondine")).toBeTruthy());
    expect(bodyRows()).toHaveLength(1);
  });

  it("filters by account, status, amounts and dates, and Clear resets them", async () => {
    const user = userEvent.setup();
    render(<Harness repos={t.repos} onOpenRegister={vi.fn()} />);
    const account = screen.getByRole("combobox", { name: "Account or category" });
    await waitFor(() =>
      expect(within(account).queryByRole("option", { name: "Rainy Day Savings" })).toBeTruthy(),
    );
    // Closed accounts only with Show closed.
    expect(within(account).queryByRole("option", { name: /Old Teal Account/ })).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: "Show closed" }));
    expect(within(account).getByRole("option", { name: "Old Teal Account (closed)" })).toBeTruthy();

    await user.selectOptions(account, String(b.savings));
    await waitFor(() => expect(countLine().textContent).toBe("1 transaction"));
    expect(within(table()).getByText("Top up rainy day")).toBeTruthy();

    await user.selectOptions(account, "");
    await user.selectOptions(screen.getByRole("combobox", { name: "Status" }), "c");
    await waitFor(() => expect(countLine().textContent).toBe("2 transactions"));

    await user.selectOptions(screen.getByRole("combobox", { name: "Status" }), "");
    // Absolute amounts: a 400.00 transfer out matches 300 to 500.
    setText("Amount from", "300");
    setText("Amount to", "500");
    await waitFor(() => expect(countLine().textContent).toBe("1 transaction"));
    expect(within(table()).getByText("Top up rainy day")).toBeTruthy();

    setText("Amount from", "");
    setText("Amount to", "");
    setText("From", "2026-02-10");
    setText("To", "2026-02-28");
    await waitFor(() => expect(countLine().textContent).toBe("2 transactions"));

    await user.click(
      within(screen.getByRole("group", { name: "Search filters" })).getByRole("button", {
        name: "Clear",
      }),
    );
    expect(screen.getByText("Type to search all your transactions.")).toBeTruthy();
    expect((screen.getByLabelText("From") as HTMLInputElement).value).toBe("");
    expect(
      (screen.getByRole("checkbox", { name: "Show closed" }) as HTMLInputElement).checked,
    ).toBe(false);
    expect(document.activeElement).toBe(searchBox());
  });

  it("shows field errors and searches nothing for an invalid amount or date range", async () => {
    const spy = vi.spyOn(t.repos.transactionSearch, "listCandidates");
    render(<Harness repos={t.repos} onOpenRegister={vi.fn()} />);
    setText("Amount from", "twelve");
    expect(screen.getByRole("alert").textContent).toBe("Enter an amount such as 45.67.");
    setText("Amount from", "");
    setText("Amount to", "1.234");
    expect(screen.getByRole("alert").textContent).toBe("Enter an amount such as 45.67.");
    setText("Amount to", "");
    setText("From", "2026-03-01");
    setText("To", "2026-02-01");
    expect(screen.getByRole("alert").textContent).toBe("From date must not be after To date.");
    await new Promise((r) => setTimeout(r, 350));
    expect(spy).not.toHaveBeenCalled();
    expect(screen.queryByText("Type to search all your transactions.")).toBeNull();
  });

  it("says when nothing matches and offers Clear", async () => {
    const user = userEvent.setup();
    render(<Harness repos={t.repos} onOpenRegister={vi.fn()} />);
    setText("Search transactions", "zzzqqq");
    const empty = await screen.findByText("No transactions match your search.");
    const box = empty.closest(".ui-empty-state") as HTMLElement;
    await user.click(within(box).getByRole("button", { name: "Clear" }));
    expect(searchBox()).toHaveProperty("value", "");
    expect(screen.getByText("Type to search all your transactions.")).toBeTruthy();
  });

  it("says when results are cut to the newest 500", async () => {
    const many = Array.from({ length: 501 }, (_, i) => candidate(1000 - i));
    const repos = withSearchRepo(async () => many);
    render(<Harness repos={repos} onOpenRegister={vi.fn()} />);
    await search("invented");
    expect(countLine().textContent).toBe(
      "Showing the newest 500 of 501 transactions. Narrow your search to see the rest.",
    );
    expect(bodyRows()).toHaveLength(500);
  });

  it("opens a row in its register by double-click, Enter or the button, not without an account", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(<Harness repos={t.repos} onOpenRegister={onOpen} />);
    const openButton = () => screen.getByRole("button", { name: "Open in register" });

    await search("sprout");
    expect(openButton()).toHaveProperty("disabled", true);
    await user.dblClick(bodyRows()[0]);
    expect(onOpen).toHaveBeenLastCalledWith(b.checking, b.split);

    setText("Search transactions", "rainy");
    await waitFor(() => expect(within(table()).queryByText("Top up rainy day")).toBeTruthy());
    const row = bodyRows()[0];
    row.focus();
    fireEvent.keyDown(row, { key: "Enter" });
    expect(onOpen).toHaveBeenLastCalledWith(b.checking, b.transfer);

    setText("Search transactions", "bistro");
    await waitFor(() => expect(within(table()).queryByText("Bistro Ondine")).toBeTruthy());
    await user.click(bodyRows()[0]);
    expect(openButton()).toHaveProperty("disabled", false);
    await user.click(openButton());
    expect(onOpen).toHaveBeenLastCalledWith(b.checking, b.cafe);
    expect(onOpen).toHaveBeenCalledTimes(3);

    // A transaction without splits has no account to open.
    setText("Search transactions", "lonely");
    await waitFor(() =>
      expect(within(table()).queryByText("Lonely placeholder note")).toBeTruthy(),
    );
    await user.click(bodyRows()[0]);
    expect(openButton()).toHaveProperty("disabled", true);
    await user.dblClick(bodyRows()[0]);
    expect(onOpen).toHaveBeenCalledTimes(3);
  });

  it("reloads results when a transaction changes on another page", async () => {
    render(<Harness repos={t.repos} onOpenRegister={vi.fn()} />);
    await search("bistro");
    await waitFor(() => expect(countLine().textContent).toBe("1 transaction"));
    await postTransaction(t.repos.ledger, {
      date: "2026-02-25",
      payee_id: null,
      memo: "Bistro gift card",
      splits: [
        { account_id: b.checking, amount_cents: -5_000 },
        { account_id: b.dining, amount_cents: 5_000 },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "Change elsewhere" }));
    await waitFor(() => expect(countLine().textContent).toBe("2 transactions"));
  });

  it("never lets an older search overwrite a newer one", async () => {
    const pending: Array<(rows: SearchCandidateRow[]) => void> = [];
    const repos = withSearchRepo(
      () => new Promise<SearchCandidateRow[]>((resolve) => pending.push(resolve)),
    );
    render(<Harness repos={repos} onOpenRegister={vi.fn()} />);
    setText("Search transactions", "first");
    await waitFor(() => expect(pending).toHaveLength(1));
    setText("Search transactions", "second");
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => {
      pending[1]([candidate(2, { payee_name: "second payee" })]);
    });
    await waitFor(() => expect(within(table()).queryByText("second payee")).toBeTruthy());
    await act(async () => {
      pending[0]([candidate(1, { payee_name: "first payee" })]);
    });
    expect(within(table()).queryByText("first payee")).toBeNull();
    expect(within(table()).getByText("second payee")).toBeTruthy();
  });

  it("shows a core error inline", async () => {
    const repos = withSearchRepo(async () => {
      throw new Error("Invented disk trouble");
    });
    render(<Harness repos={repos} onOpenRegister={vi.fn()} />);
    setText("Search transactions", "anything");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not search");
    expect(alert.textContent).toContain("Invented disk trouble");
  });
});

// ---- Ctrl+F through the App shell -------------------------------------------------------------

describe("Ctrl+F through the app shell", () => {
  beforeEach(() => {
    persistedSettings = {
      bookPath: "/tmp/fin-app/fin-app.db",
      bookMode: "local",
      lastSharedPath: null,
      defaultYear: null,
      backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
    };
  });

  it("opens Search from a page tab, and focuses the find box in a register tab", async () => {
    const user = userEvent.setup();
    vi.resetModules();
    const rtl = await import("@testing-library/react");
    const App = (await import("../src/App")).default;
    rtl.render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });

    // Not a register: Ctrl+F opens Search and focuses its box.
    expect(fireEvent.keyDown(window, { key: "f", ctrlKey: true })).toBe(false);
    await screen.findByRole("heading", { level: 1, name: "Search" });
    await waitFor(() => expect(document.activeElement).toBe(searchBox()));

    // On Search already, Ctrl+F focuses the box again.
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    await waitFor(() => expect(document.activeElement).toBe(searchBox()));

    // A result opens its register tab at the transaction.
    await user.type(searchBox(), "sprout");
    await waitFor(() => expect(table()).toBeTruthy());
    await user.dblClick(bodyRows()[0]);
    const findBox = await screen.findByRole("searchbox", { name: "Find in register" });
    expect(screen.getByRole("tab", { name: /Maple Checking/, selected: true })).toBeTruthy();
    await waitFor(() =>
      expect(
        document.querySelector('tr[data-transaction-id][aria-selected="true"]')?.textContent,
      ).toMatch(/sprout/i),
    );

    // In the register tab Ctrl+F focuses its find box, not Search.
    await waitFor(() => expect(document.activeElement).not.toBe(findBox));
    expect(fireEvent.keyDown(window, { key: "f", ctrlKey: true })).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(findBox));
    expect(screen.getByRole("tab", { name: /Maple Checking/, selected: true })).toBeTruthy();
    rtl.cleanup();
  });
});
