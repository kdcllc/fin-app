// @vitest-environment jsdom
import React, { StrictMode } from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type {
  GnucashBook,
  GnucashBookAccount,
  GnucashBookTransaction,
  GnucashTransactionList,
} from "../src/core/gnucash-types";
import { FullImportTab } from "../src/pages/gnucash/FullImportTab";
import {
  GnuCashImportPanel,
  type GnuCashImportPanelProps,
} from "../src/pages/gnucash/GnuCashImportPanel";
import {
  GnuCashSetupSection,
  type GnuCashSetupSectionProps,
} from "../src/pages/gnucash/GnuCashSetupSection";
import { BOOK_CHANGE_WARNING } from "../src/pages/gnucash/model";
import type { FullImportState } from "../src/pages/gnucash/use-full-import";
import { openTestDb, type TestDb } from "./support/test-db";

const FIXTURE_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "./fixtures/gnucash/reader-output.json",
);

const CHECKING_GUID = "a0000000000000000000000000000002";
const ELECTRIC_GUID = "a0000000000000000000000000000007";
const GROCERIES_GUID = "a0000000000000000000000000000008";
const INEXACT_GUID = "t0000000000000000000000000000000d";

const loadGnucashBookStateMock = vi.fn();
const updateGnucashBookStateMock = vi.fn();
const gnucashProbeBookMock = vi.fn();
const gnucashListAccountsMock = vi.fn();
const gnucashListTransactionsMock = vi.fn();
const gnucashReadBookMock = vi.fn();
const backupNowMock = vi.fn();
const loadSettingsMock = vi.fn();

const commitHook = vi.hoisted(() => ({
  override: null as null | ((...args: unknown[]) => Promise<unknown>),
}));

vi.mock("../src/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core")>();
  return {
    ...actual,
    commitGnucashImport: (...args: Parameters<typeof actual.commitGnucashImport>) =>
      commitHook.override !== null
        ? commitHook.override(...args)
        : actual.commitGnucashImport(...args),
  };
});

vi.mock("../src/backup", () => ({
  backupNow: (retention: number) => backupNowMock(retention),
}));

vi.mock("../src/settings", () => ({
  loadSettings: () => loadSettingsMock(),
}));

vi.mock("../src/gnucash-book", () => ({
  gnucashReadBook: (path: string) => gnucashReadBookMock(path),
  loadGnucashBookState: () => loadGnucashBookStateMock(),
  updateGnucashBookState: (patch: unknown) => updateGnucashBookStateMock(patch),
  gnucashProbeBook: (path: string) => gnucashProbeBookMock(path),
  gnucashListAccounts: (path: string) => gnucashListAccountsMock(path),
  gnucashListTransactions: (path: string, accountGuids: string[], from: string, to: string) =>
    gnucashListTransactionsMock(path, accountGuids, from, to),
}));

interface ReaderFixture {
  probe: { status: string; schemaVersion: number };
  accounts: import("../src/core").GnucashAccount[];
  transactionList: GnucashTransactionList;
}

function loadFixture(): ReaderFixture {
  return JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as ReaderFixture;
}

function linkedBookState(importAccountGuids: string[] = [CHECKING_GUID]) {
  return {
    bookPath: "/tmp/fixture-book.gnucash",
    importAccountGuids,
    lastImportAt: null as string | null,
  };
}

async function clickTab(user: ReturnType<typeof userEvent.setup>, label: string) {
  await user.click(screen.getByRole("tab", { name: label }));
}

const LINKED_PATH = "/tmp/fixture-book.gnucash";
/** An invented GnuCash guid no fixture uses: a saved mapping that touches no planned row. */
const UNUSED_MAPPED_GUID = "f0000000000000000000000000000001";

/** Settings' GnuCash section: Link book and Account mapping. */
async function renderSetup(db: TestDb, props: Partial<GnuCashSetupSectionProps> = {}) {
  render(<GnuCashSetupSection repos={db.repos} {...props} />);
  await screen.findByRole("tablist", { name: "GnuCash setup" });
}

function panelElement(db: TestDb, props: Partial<GnuCashImportPanelProps> = {}) {
  return (
    <GnuCashImportPanel
      db={db.db}
      repos={db.repos}
      paths={[LINKED_PATH]}
      onStageChange={() => {}}
      {...props}
    />
  );
}

/** Picks Full import or Import a date range once the panel offers the choice. */
async function choose(
  user: ReturnType<typeof userEvent.setup>,
  label: "Full import" | "Import a date range",
) {
  await user.click(await screen.findByRole("button", { name: label }));
}

/** A date-range import needs at least one saved account mapping. */
async function ensureMapping(db: TestDb) {
  const accounts = await db.repos.accounts.list({ includeArchived: true });
  if (accounts.some((account) => account.gnucash_guid !== null)) return;
  await db.repos.accounts.insert({
    name: "Mapped elsewhere",
    kind: "checking",
    gnucash_guid: UNUSED_MAPPED_GUID,
  });
}

/** The Import page's GnuCash panel on its date-range import, for the linked book. */
async function openDateRange(
  db: TestDb,
  user: ReturnType<typeof userEvent.setup>,
  props: Partial<GnuCashImportPanelProps> = {},
  strict = false,
) {
  await ensureMapping(db);
  const element = panelElement(db, props);
  render(strict ? <StrictMode>{element}</StrictMode> : element);
  await choose(user, "Import a date range");
}

describe("GnuCash setup section and import panel", () => {
  let t: TestDb;
  let fixture: ReaderFixture;

  beforeEach(() => {
    fixture = loadFixture();
    t = openTestDb();

    loadGnucashBookStateMock.mockReset();
    updateGnucashBookStateMock.mockReset();
    gnucashProbeBookMock.mockReset();
    gnucashListAccountsMock.mockReset();
    gnucashListTransactionsMock.mockReset();

    loadGnucashBookStateMock.mockResolvedValue(linkedBookState());
    updateGnucashBookStateMock.mockImplementation(async (patch) => ({
      ...linkedBookState(),
      ...patch,
    }));
    gnucashProbeBookMock.mockResolvedValue(fixture.probe);
    gnucashListAccountsMock.mockResolvedValue(fixture.accounts);
    gnucashListTransactionsMock.mockResolvedValue(fixture.transactionList);
  });

  afterEach(() => {
    cleanup();
    t.close();
  });

  async function renderPage(props: Partial<GnuCashSetupSectionProps> = {}) {
    await renderSetup(t, props);
  }

  it("renders each tab and choice with its own controls", async () => {
    const user = userEvent.setup();
    await renderPage();

    expect(screen.getByRole("tab", { name: "Link book", selected: true })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Choose / re-link book" })).toBeTruthy();

    await clickTab(user, "Account mapping");
    await screen.findByRole("heading", { name: "Fin-app accounts" });

    cleanup();
    await openDateRange(t, user);
    expect(await screen.findByRole("button", { name: "Plan import" })).toBeTruthy();
  });

  it("setup has exactly the Link book, Account mapping and Push tabs; the panel offers two imports", async () => {
    await renderPage();

    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Link book",
      "Account mapping",
      "Push",
    ]);
    expect(screen.queryByRole("tab", { name: "Export" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "Reconcile" })).toBeNull();

    cleanup();
    render(panelElement(t));
    expect(await screen.findByRole("button", { name: "Full import" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Import a date range" })).toBeTruthy();
    expect(screen.queryByRole("tab")).toBeNull();
  });

  it("links an XML book and shows the Full import note", async () => {
    const user = userEvent.setup();
    const xmlPath = "/tmp/book.gnucash";
    const pickBookPath = vi.fn(async () => xmlPath);

    loadGnucashBookStateMock.mockResolvedValue({
      bookPath: null,
      importAccountGuids: [],
      lastImportAt: null,
    });
    gnucashProbeBookMock.mockResolvedValue({ status: "xml" });

    await renderPage({ pickBookPath });
    await user.click(await screen.findByRole("button", { name: "Choose / re-link book" }));

    await screen.findByText(
      "XML book linked — use Full import. Account mapping and Import need a sqlite3 book.",
    );
    expect(updateGnucashBookStateMock).toHaveBeenCalledWith(
      expect.objectContaining({ bookPath: xmlPath }),
    );
  });

  it("blocks mapping/import when the linked book is missing", async () => {
    const user = userEvent.setup();

    loadGnucashBookStateMock.mockResolvedValue({
      bookPath: "/tmp/missing.gnucash",
      importAccountGuids: [CHECKING_GUID],
      lastImportAt: null,
    });
    gnucashProbeBookMock.mockResolvedValue({ status: "missing" });

    await renderPage();

    await clickTab(user, "Account mapping");
    expect(screen.getByText(/linked GnuCash book file could not be found/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Re-link book" })).toBeTruthy();

    await clickTab(user, "Link book");
    expect(await screen.findByRole("button", { name: "Choose / re-link book" })).toBeTruthy();

    cleanup();
    render(panelElement(t, { paths: ["/tmp/missing.gnucash"] }));
    await choose(user, "Import a date range");
    expect(screen.getByText(/linked GnuCash book file could not be found/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open GnuCash settings" })).toBeTruthy();
  });

  it("persists account mapping when Apply is clicked on a suggestion", async () => {
    const user = userEvent.setup();
    const account = await t.repos.accounts.insert({
      name: "Checking …9002",
      kind: "checking",
      last4: "9002",
    });

    await renderPage();
    await clickTab(user, "Account mapping");
    await screen.findByRole("heading", { name: "Account suggestions" });

    const applyButtons = screen.getAllByRole("button", { name: /^Apply mapping for/ });
    await user.click(applyButtons[0]);

    await waitFor(async () => {
      const row = await t.repos.accounts.get(account.id);
      expect(row?.gnucash_guid).toBe(CHECKING_GUID);
    });
  });

  it("shows every import review bucket including unreadable reader errors", async () => {
    const user = userEvent.setup();
    const checkingId = (
      await t.repos.accounts.insert({
        name: "Checking",
        kind: "checking",
        gnucash_guid: CHECKING_GUID,
      })
    ).id;
    const electricId = (
      await t.repos.categories.insert({ name: "Electric", gnucash_guid: ELECTRIC_GUID })
    ).id;
    const payeeId = (await t.repos.payees.insert({ name: "Existing Payee" })).id;

    await t.repos.payments.insert({
      payee_id: payeeId,
      account_id: checkingId,
      category_id: electricId,
      date: "2026-03-10",
      amount_cents: 4858,
      source: "gnucash",
      external_ref: "review-updated",
      memo: "Existing",
    });
    await t.repos.payments.insert({
      payee_id: payeeId,
      account_id: checkingId,
      category_id: electricId,
      date: "2026-03-12",
      amount_cents: 2500,
      source: "manual",
    });

    const reviewList: GnucashTransactionList = {
      transactions: [
        {
          txn_guid: "review-new",
          post_date: "2026-03-15",
          description: "Existing Payee",
          splits: [
            {
              split_guid: "s-new-fund",
              account_guid: CHECKING_GUID,
              memo: "",
              value_cents: -3000,
            },
            {
              split_guid: "s-new-exp",
              account_guid: ELECTRIC_GUID,
              memo: "",
              value_cents: 3000,
            },
          ],
        },
        {
          txn_guid: "review-updated",
          post_date: "2026-03-10",
          description: "Existing",
          splits: [
            {
              split_guid: "s-upd-fund",
              account_guid: CHECKING_GUID,
              memo: "",
              value_cents: -5000,
            },
            {
              split_guid: "s-upd-exp",
              account_guid: ELECTRIC_GUID,
              memo: "",
              value_cents: 5000,
            },
          ],
        },
        {
          txn_guid: "review-merge",
          post_date: "2026-03-12",
          description: "Existing Payee",
          splits: [
            {
              split_guid: "s-merge-fund",
              account_guid: CHECKING_GUID,
              memo: "",
              value_cents: -2500,
            },
            {
              split_guid: "s-merge-exp",
              account_guid: ELECTRIC_GUID,
              memo: "",
              value_cents: 2500,
            },
          ],
        },
        {
          txn_guid: "review-unmapped",
          post_date: "2026-03-20",
          description: "No mapping",
          splits: [
            {
              split_guid: "s-bad-fund",
              account_guid: "missing-funding-guid",
              memo: "",
              value_cents: -100,
            },
            {
              split_guid: "s-bad-exp",
              account_guid: ELECTRIC_GUID,
              memo: "",
              value_cents: 100,
            },
          ],
        },
      ],
      errors: [
        {
          txn_guid: INEXACT_GUID,
          post_date: "2026-02-20",
          description: "Inexact rational txn",
          reason: "inexact rational: -1/3 cannot be represented at fraction 100",
        },
      ],
    };

    gnucashListTransactionsMock.mockResolvedValue(reviewList);

    await openDateRange(t, user);
    await user.click(screen.getByRole("button", { name: "Plan import" }));

    await screen.findByRole("heading", { name: /^New \(1\)$/ });
    expect(screen.getByRole("heading", { name: /^Updated \(1\)$/ })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /^Merge candidates \(1\)$/ })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /^Unmappable \(1\)$/ })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /^Unreadable \(1\)$/ })).toBeTruthy();

    expect(screen.getByText("review-unmapped")).toBeTruthy();
    expect(screen.getByText(INEXACT_GUID)).toBeTruthy();
    expect(screen.getByText(/inexact rational/i)).toBeTruthy();
    expect(screen.getByText(/amount_cents/i)).toBeTruthy();

    const unreadableRow = screen.getByText(INEXACT_GUID).closest("tr");
    expect(unreadableRow).toBeTruthy();
    expect(within(unreadableRow!).queryByRole("checkbox")).toBeNull();
  });

  it("keeps commit disabled when new row is approved before payee confirmation", async () => {
    const user = userEvent.setup();
    await t.repos.accounts.insert({
      name: "Checking",
      kind: "checking",
      gnucash_guid: CHECKING_GUID,
    });
    await t.repos.categories.insert({ name: "Groceries", gnucash_guid: GROCERIES_GUID });

    gnucashListTransactionsMock.mockResolvedValue({
      transactions: [
        {
          txn_guid: "payee-new-txn",
          post_date: "2026-04-01",
          description: "Totally New Vendor",
          splits: [
            {
              split_guid: "s1",
              account_guid: CHECKING_GUID,
              memo: "",
              value_cents: -500,
            },
            {
              split_guid: "s2",
              account_guid: GROCERIES_GUID,
              memo: "",
              value_cents: 500,
            },
          ],
        },
      ],
      errors: [],
    });

    await openDateRange(t, user);
    await user.click(screen.getByRole("button", { name: "Plan import" }));
    await screen.findByText("Suggested: Totally New Vendor");

    const commitButton = () =>
      screen.getByRole("button", { name: "Commit import" }) as HTMLButtonElement;

    await user.click(screen.getByRole("checkbox"));
    expect(commitButton().disabled).toBe(true);
    expect(screen.getByText(/Confirm or select a payee for 1 new row/i)).toBeTruthy();

    const beforePayees = await t.db.select<{ count: number }>(
      "SELECT COUNT(*) AS count FROM payees",
    );
    const beforeTransactions = await t.db.select<{ count: number }>(
      "SELECT COUNT(*) AS count FROM transactions",
    );

    await user.click(screen.getByRole("button", { name: /^Create payee/ }));
    await waitFor(() => {
      expect(commitButton().disabled).toBe(false);
    });

    const afterPayees = await t.db.select<{ count: number }>(
      "SELECT COUNT(*) AS count FROM payees",
    );
    expect(afterPayees[0].count).toBe(beforePayees[0].count + 1);

    await user.click(commitButton());
    await screen.findByText(/Import complete:/);

    expect(
      await t.db.select<{ count: number }>("SELECT COUNT(*) AS count FROM transactions"),
    ).toEqual([{ count: beforeTransactions[0].count + 1 }]);
    expect(
      await t.db.select<{ external_ref: string; amount_cents: number }>(
        `SELECT t.external_ref AS external_ref, s.amount_cents AS amount_cents
           FROM transactions t JOIN splits s ON s.transaction_id = t.id
          WHERE t.external_ref = 'payee-new-txn'
          ORDER BY s.amount_cents`,
      ),
    ).toEqual([
      { external_ref: "payee-new-txn", amount_cents: -500 },
      { external_ref: "payee-new-txn", amount_cents: 500 },
    ]);
  });

  it("requires payee auto-create confirmation before commit succeeds", async () => {
    const user = userEvent.setup();
    await t.repos.accounts.insert({
      name: "Checking",
      kind: "checking",
      gnucash_guid: CHECKING_GUID,
    });
    await t.repos.categories.insert({ name: "Groceries", gnucash_guid: GROCERIES_GUID });

    gnucashListTransactionsMock.mockResolvedValue({
      transactions: [
        {
          txn_guid: "payee-new-txn",
          post_date: "2026-04-01",
          description: "Totally New Vendor",
          splits: [
            {
              split_guid: "s1",
              account_guid: CHECKING_GUID,
              memo: "",
              value_cents: -500,
            },
            {
              split_guid: "s2",
              account_guid: GROCERIES_GUID,
              memo: "",
              value_cents: 500,
            },
          ],
        },
      ],
      errors: [],
    });

    await openDateRange(t, user);
    await user.click(screen.getByRole("button", { name: "Plan import" }));
    await screen.findByText("Suggested: Totally New Vendor");
    expect(screen.getByText(/Confirm or select a payee for 1 new row/i)).toBeTruthy();

    const beforePayees = await t.db.select<{ count: number }>(
      "SELECT COUNT(*) AS count FROM payees",
    );
    await user.click(screen.getByRole("button", { name: /^Create payee/ }));
    await waitFor(() => {
      expect(screen.queryByText(/Confirm or select a payee for 1 new row/i)).toBeNull();
    });

    const afterPayees = await t.db.select<{ count: number }>(
      "SELECT COUNT(*) AS count FROM payees",
    );
    expect(afterPayees[0].count).toBe(beforePayees[0].count + 1);

    const commitButton = screen.getByRole("button", { name: "Commit import" }) as HTMLButtonElement;
    expect(commitButton.disabled).toBe(false);
    await user.click(commitButton);
    await screen.findByText(/Import complete:/);
    expect(
      await t.db.select<{ count: number }>("SELECT COUNT(*) AS count FROM transactions"),
    ).toEqual([{ count: 0 }]);
  });

  it("lists eligible accounts nested under ROOT and placeholder parents on a real-book-shaped tree", async () => {
    const user = userEvent.setup();
    const acct = (
      guid: string,
      name: string,
      account_type: string,
      parent_guid: string | null,
      full_path: string,
      placeholder = false,
    ) => ({
      guid,
      name,
      account_type,
      parent_guid,
      placeholder,
      commodity_mnemonic: "USD",
      commodity_fraction: 100,
      full_path,
    });
    gnucashListAccountsMock.mockResolvedValue([
      acct("r00", "Root Account", "ROOT", null, "", true),
      acct("r01", "Assets", "ASSET", "r00", "Assets", true),
      acct("r02", "Liabilities", "LIABILITY", "r00", "Liabilities", true),
      acct("r03", "Checking", "BANK", "r01", "Assets:Checking"),
      acct("r04", "Visa", "CREDIT", "r02", "Liabilities:Visa"),
      acct("r05", "Checking Sub", "BANK", "r03", "Assets:Checking:Checking Sub"),
    ]);
    loadGnucashBookStateMock.mockResolvedValue(linkedBookState([]));

    await openDateRange(t, user);

    const checking = await screen.findByRole("checkbox", { name: "Assets:Checking" });
    const sub = screen.getByRole("checkbox", { name: "Assets:Checking:Checking Sub" });
    const visa = screen.getByRole("checkbox", { name: "Liabilities:Visa" });
    const checkingNode = checking.closest("li") as HTMLElement;
    expect(checkingNode.contains(sub)).toBe(true);
    expect(checkingNode.contains(visa)).toBe(false);

    expect(screen.getAllByRole("checkbox")).toHaveLength(3);
    expect(screen.queryByRole("checkbox", { name: /^Root Account$/ })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /^Assets$/ })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /^Liabilities$/ })).toBeNull();
    expect(screen.queryByText("No eligible GnuCash accounts loaded.")).toBeNull();

    const plan = screen.getByRole("button", { name: "Plan import" }) as HTMLButtonElement;
    expect(plan.disabled).toBe(true);
    await user.click(checking);
    expect(plan.disabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Full import tab (hand-built books, placeholder data only)
// ---------------------------------------------------------------------------

const ROOT = "root-guid";
const g = (path: string) => `g-${path}`;

function bookAcct(
  path: string,
  type: string,
  extra: Partial<GnucashBookAccount> = {},
): GnucashBookAccount {
  const segments = path.split(":");
  return {
    guid: g(path),
    name: segments[segments.length - 1],
    account_type: type,
    parent_guid: segments.length === 1 ? ROOT : g(segments.slice(0, -1).join(":")),
    placeholder: false,
    hidden: false,
    description: "",
    commodity_namespace: "CURRENCY",
    commodity_mnemonic: "USD",
    commodity_fraction: 100,
    full_path: path,
    ...extra,
  };
}

let splitCounter = 0;
function bookTxn(
  guid: string,
  date: string,
  description: string,
  fundingPath: string,
  expensePath: string,
  cents: number,
): GnucashBookTransaction {
  splitCounter += 1;
  const split = (path: string, value: number) => ({
    split_guid: `s-${(splitCounter += 1)}`,
    account_guid: g(path),
    memo: "",
    action: "",
    value_cents: value,
    reconcile_state: "n",
  });
  return {
    txn_guid: guid,
    post_date: date,
    num: "",
    description,
    currency_mnemonic: "USD",
    splits: [split(fundingPath, -cents), split(expensePath, cents)],
  };
}

function makeBook(
  accounts: GnucashBookAccount[],
  transactions: GnucashBookTransaction[] = [],
  skipped: GnucashBook["skipped"] = [],
): GnucashBook {
  const root: GnucashBookAccount = {
    guid: ROOT,
    name: "Root Account",
    account_type: "ROOT",
    parent_guid: null,
    placeholder: false,
    hidden: false,
    description: "",
    commodity_namespace: "",
    commodity_mnemonic: "",
    commodity_fraction: 0,
    full_path: "",
  };
  return {
    format: "sqlite",
    root_guid: ROOT,
    accounts: [root, ...accounts],
    transactions,
    skipped,
    counts: {
      accounts: accounts.length + 1,
      transactions: transactions.length,
      prices: 0,
      scheduled_transactions: 0,
      budgets: 0,
    },
  };
}

describe("GnuCash Full import choice", () => {
  let t: TestDb;
  const user = () => userEvent.setup();

  async function count(table: string): Promise<number> {
    const [row] = await t.db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
    return row.n;
  }

  beforeEach(() => {
    t = openTestDb();
    for (const m of [
      loadGnucashBookStateMock,
      updateGnucashBookStateMock,
      gnucashProbeBookMock,
      gnucashListAccountsMock,
      gnucashListTransactionsMock,
      gnucashReadBookMock,
      backupNowMock,
      loadSettingsMock,
    ]) {
      m.mockReset();
    }
    loadGnucashBookStateMock.mockResolvedValue(linkedBookState());
    updateGnucashBookStateMock.mockImplementation(async (patch) => ({
      ...linkedBookState(),
      ...patch,
    }));
    gnucashProbeBookMock.mockResolvedValue({ status: "ok", schemaVersion: 19920 });
    gnucashListAccountsMock.mockResolvedValue([]);
    backupNowMock.mockResolvedValue({ fileName: "b", path: "/b", createdAt: "x", sizeBytes: 1 });
    loadSettingsMock.mockResolvedValue({
      bookPath: null,
      defaultYear: null,
      backups: { enabled: true, retention: 7, intervalDays: 7, lastBackupAt: null },
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    t.close();
  });

  async function openFullImport(book?: GnucashBook) {
    if (book !== undefined) gnucashReadBookMock.mockResolvedValue(book);
    render(panelElement(t));
    await choose(userEventInstance, "Full import");
  }
  let userEventInstance: ReturnType<typeof userEvent.setup>;
  beforeEach(() => {
    userEventInstance = user();
  });

  async function loadBook() {
    await userEventInstance.click(screen.getByRole("button", { name: "Load book" }));
    await screen.findByRole("heading", { name: "Preview" });
  }

  async function startImport() {
    await userEventInstance.click(screen.getByRole("button", { name: "Back up and import" }));
    await userEventInstance.click(screen.getByRole("button", { name: "Confirm" }));
  }

  /** Checking + Groceries match existing accounts; Savings is created; one overlap, one new. */
  async function richScenario() {
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const groceries = await t.repos.categories.insert({ name: "Groceries" });
    const acme = await t.repos.payees.insert({ name: "Acme Market" });
    await t.repos.payments.insert({
      payee_id: acme.id,
      account_id: checking.id,
      category_id: groceries.id,
      date: "2024-03-10",
      amount_cents: 2500,
      source: "manual",
    });
    return makeBook(
      [
        bookAcct("Assets", "ASSET", { placeholder: true }),
        bookAcct("Expenses", "EXPENSE", { placeholder: true }),
        bookAcct("Opening Balances", "EQUITY"),
        bookAcct("Checking", "BANK"),
        bookAcct("Groceries", "EXPENSE"),
        bookAcct("Savings", "BANK", { hidden: true }),
      ],
      [
        bookTxn("t-overlap", "2024-03-12", "Acme Market", "Checking", "Groceries", 2500),
        bookTxn("t-new", "2024-03-15", "Other Shop", "Savings", "Groceries", 1000),
      ],
      [{ kind: "price", guid: "p1", description: "USD/EUR", reason: "prices are not imported" }],
    );
  }

  it("shows the Link a book message and no actions when nothing is linked", async () => {
    // The panel always links its book first; the tab's own empty state is checked directly.
    render(<FullImportTab full={{} as FullImportState} bookPath={null} onOpenLink={() => {}} />);
    expect(screen.getByText("Link a GnuCash book first.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Load book" })).toBeNull();
  });

  it("keeps Mapping and Import blocked for XML books with the reworded message", async () => {
    gnucashProbeBookMock.mockResolvedValue({ status: "xml" });
    await renderSetup(t);
    await screen.findByText(/XML book linked — use Full import/);
    const message =
      "The linked file is a GnuCash XML book. Use Full import, or open it in GnuCash, choose File → Save As, save as sqlite3, and link that file for mapping or import.";
    await clickTab(userEventInstance, "Account mapping");
    expect(screen.getByText(message)).toBeTruthy();
    cleanup();
    render(panelElement(t));
    await choose(userEventInstance, "Import a date range");
    expect(screen.getByText(message)).toBeTruthy();
    await choose(userEventInstance, "Full import");
    expect(screen.getByRole("button", { name: "Load book" })).toBeTruthy();
  });

  it("shows a load error inline and writes nothing", async () => {
    gnucashReadBookMock.mockRejectedValue(new Error("cannot read book"));
    await openFullImport();
    await userEventInstance.click(screen.getByRole("button", { name: "Load book" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("cannot read book");
    expect(screen.queryByRole("heading", { name: "Preview" })).toBeNull();
    expect(await count("transactions")).toBe(0);
  });

  it("previews counts, mapped accounts, created accounts, payees, overlaps and not-imported items", async () => {
    await openFullImport(await richScenario());
    await loadBook();

    expect(
      screen.getByText(
        "Accounts: 1 to create, 0 reuse, 2 matched, 3 map to fin-app system accounts, 0 skip",
      ),
    ).toBeTruthy();
    expect(screen.getByText("Payees to create: 1")).toBeTruthy();
    expect(
      screen.getByText("Transactions: 1 new, 0 already imported, 1 overlaps, 1 not imported"),
    ).toBeTruthy();
    expect(screen.getByText("Expenses — maps to fin-app Expenses")).toBeTruthy();
    expect(screen.getByText("Assets — maps to fin-app Assets")).toBeTruthy();
    expect(screen.getByText("Opening Balances — maps to fin-app Opening Balances")).toBeTruthy();
    expect(screen.getByText("Savings — parent: top level [closed]")).toBeTruthy();
    expect(screen.getByText("Other Shop")).toBeTruthy();
    expect(screen.getByText("price: USD/EUR — prices are not imported")).toBeTruthy();

    const overlapRow = screen.getByText("2024-03-12").closest("tr") as HTMLElement;
    expect(within(overlapRow).getByText("$25.00")).toBeTruthy();
    expect(within(overlapRow).getByText("manual on 2024-03-10")).toBeTruthy();
    const select = within(overlapRow).getByRole("combobox") as HTMLSelectElement;
    expect(select.value).toBe("link");
  });

  it("preselects the suggested match; Create new creates an account, switching back links the existing one", async () => {
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    await openFullImport(makeBook([bookAcct("Checking", "BANK")]));
    await loadBook();

    const select = () =>
      screen.getByRole("combobox", { name: "Match for Checking" }) as HTMLSelectElement;
    expect(select().value).toBe(String(checking.id));
    expect(screen.getByText(/Name match/)).toBeTruthy();

    await userEventInstance.selectOptions(select(), "create");
    await waitFor(() => expect(screen.getByText(/1 to create/)).toBeTruthy());
    await startImport();
    await screen.findByText(/created 1 accounts and 0 payees, matched 0 existing accounts/);
    const rows = await t.repos.ledger.listAccounts();
    expect(rows.filter((a) => a.name === "Checking")).toHaveLength(2);
    cleanup();

    // fresh db: switch away and back again links without creating
    t.close();
    t = openTestDb();
    const checking2 = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const before = (await t.repos.ledger.listAccounts()).length;
    await openFullImport(makeBook([bookAcct("Checking", "BANK")]));
    await loadBook();
    await userEventInstance.selectOptions(select(), "create");
    await waitFor(() => expect(screen.getByText(/1 to create/)).toBeTruthy());
    await userEventInstance.selectOptions(select(), String(checking2.id));
    await waitFor(() => expect(screen.getByText(/0 to create, 0 reuse, 1 matched/)).toBeTruthy());
    await startImport();
    await screen.findByText(/created 0 accounts and 0 payees, matched 1 existing accounts/);
    const after = await t.repos.ledger.listAccounts();
    expect(after).toHaveLength(before);
    expect(after.find((a) => a.id === checking2.id)?.gnucash_guid).toBe(g("Checking"));
  });

  it("shows a ValidationError in an alert when two rows choose the same fin-app account", async () => {
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    await openFullImport(
      makeBook([bookAcct("Checking", "BANK"), bookAcct("Checking Two", "BANK")]),
    );
    await loadBook();
    const first = () => screen.getByRole("combobox", { name: "Match for Checking" });
    const second = () => screen.getByRole("combobox", { name: "Match for Checking Two" });
    const before = await count("accounts");

    await userEventInstance.selectOptions(first(), "create");
    await waitFor(() => expect((first() as HTMLSelectElement).value).toBe("create"));
    await userEventInstance.selectOptions(second(), String(checking.id));
    await waitFor(() => expect((second() as HTMLSelectElement).value).toBe(String(checking.id)));
    await userEventInstance.selectOptions(first(), String(checking.id));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/is chosen for both/);
    expect(await count("accounts")).toBe(before);
    expect(await count("transactions")).toBe(0);
  });

  it("links overlaps by default and imports as new when the row is switched", async () => {
    const book = await richScenario();
    await openFullImport(book);
    await loadBook();
    const overlapRow = () => screen.getByText("2024-03-12").closest("tr") as HTMLElement;
    await userEventInstance.selectOptions(within(overlapRow()).getByRole("combobox"), "import");
    const txnsBefore = await count("transactions");
    await startImport();
    await screen.findByText(
      /^Imported 2 transactions, created 1 accounts and 1 payees, matched 2 existing accounts, linked 0 existing payments\.$/,
    );
    expect(await count("transactions")).toBe(txnsBefore + 2);
  });

  it("links the overlap to the existing payment by default", async () => {
    await openFullImport(await richScenario());
    await loadBook();
    const txnsBefore = await count("transactions");
    await startImport();
    await screen.findByText(
      "Imported 1 transactions, created 1 accounts and 1 payees, matched 2 existing accounts, linked 1 existing payments.",
    );
    expect(await count("transactions")).toBe(txnsBefore + 1);
    expect(await count("gnucash_import_links")).toBe(1);
  });

  it("asks for confirmation in-page; Cancel does nothing and window.confirm/alert are never used", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    const alertSpy = vi.spyOn(window, "alert");
    await openFullImport(await richScenario());
    await loadBook();
    await userEventInstance.click(screen.getByRole("button", { name: "Back up and import" }));
    expect(screen.getByRole("button", { name: "Confirm" })).toBeTruthy();
    await userEventInstance.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
    expect(backupNowMock).not.toHaveBeenCalled();
    expect(await count("transactions")).toBe(1);
    await startImport();
    await screen.findByText(/^Imported /);
    expect(backupNowMock).toHaveBeenCalledWith(7);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it("does not commit when the backup fails", async () => {
    backupNowMock.mockRejectedValue(new Error("disk full"));
    await openFullImport(await richScenario());
    await loadBook();
    const before = await count("transactions");
    await startImport();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Backup failed — nothing was imported: disk full");
    expect(await count("transactions")).toBe(before);
    expect(await count("gnucash_import_links")).toBe(0);
  });

  it("waits for the backup before committing", async () => {
    let release: () => void = () => {};
    backupNowMock.mockReturnValue(
      new Promise((resolveBackup) => {
        release = () => resolveBackup({ fileName: "b", path: "/b", createdAt: "x", sizeBytes: 1 });
      }),
    );
    await openFullImport(await richScenario());
    await loadBook();
    const before = await count("transactions");
    await startImport();
    await waitFor(() => expect(backupNowMock).toHaveBeenCalled());
    expect(await count("transactions")).toBe(before);
    release();
    await screen.findByText(/^Imported /);
    expect(await count("transactions")).toBe(before + 1);
  });

  it("re-plans after commit; a second import is not offered (nothing to write)", async () => {
    await openFullImport(await richScenario());
    await loadBook();
    await startImport();
    await screen.findByText(/^Imported 1 transactions/);
    expect(
      screen.getByText("Transactions: 0 new, 2 already imported, 0 overlaps, 1 not imported"),
    ).toBeTruthy();
    expect(screen.getByText("Nothing to import — this book is already up to date.")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Back up and import" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(backupNowMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // Polish: mapping links, summary-driven preview, scrolling, warnings
  // -------------------------------------------------------------------------

  const gcAcct = (
    guid: string,
    type: string,
    full_path: string,
    extra: { placeholder?: boolean; parent_guid?: string | null } = {},
  ) => ({
    guid,
    name: full_path.split(":").pop() ?? full_path,
    account_type: type,
    parent_guid: extra.parent_guid ?? null,
    placeholder: extra.placeholder ?? false,
    commodity_mnemonic: "USD",
    commodity_fraction: 100,
    full_path,
  });

  async function openMapping(accounts: ReturnType<typeof gcAcct>[]) {
    gnucashListAccountsMock.mockResolvedValue(accounts);
    await renderSetup(t);
    await clickTab(userEventInstance, "Account mapping");
    await screen.findByRole("heading", { name: "Fin-app accounts" });
  }

  const CONFIRM_TEXT =
    "Changing this link means a later Full import may create a second account for it.";
  const rowOf = (name: string) => screen.getByText(name).closest("tr") as HTMLElement;
  const guidOf = async (id: number) => (await t.repos.accounts.get(id))?.gnucash_guid ?? null;

  const MAPPING_BOOK = [
    gcAcct("gc-checking", "BANK", "Assets:Checking"),
    gcAcct("gc-savings", "BANK", "Assets:Savings"),
    gcAcct("gc-brokerage", "INCOME", "Assets:Brokerage"),
    gcAcct("gc-property", "ASSET", "Assets:Property"),
  ];

  it("shows a link to a non-eligible or unknown GnuCash account as selected '(linked)'", async () => {
    const brokerage = await t.repos.accounts.insert({
      name: "Brokerage",
      kind: "checking",
      gnucash_guid: "gc-brokerage",
    });
    await t.repos.accounts.insert({ name: "Ghost", kind: "checking", gnucash_guid: "gone-guid" });
    await openMapping(MAPPING_BOOK);

    const select = within(rowOf("Brokerage")).getByRole("combobox") as HTMLSelectElement;
    expect(select.value).toBe("gc-brokerage");
    expect(select.selectedOptions[0].textContent).toBe("Assets:Brokerage (linked)");
    const ghost = within(rowOf("Ghost")).getByRole("combobox") as HTMLSelectElement;
    expect(ghost.selectedOptions[0].textContent).toBe("gone-guid (linked)");
    expect(await guidOf(brokerage.id)).toBe("gc-brokerage");
  });

  it("offers the ASSET target again after a change so the original link can be restored", async () => {
    const acc = await t.repos.accounts.insert({
      name: "Property",
      kind: "savings",
      gnucash_guid: "gc-property",
    });
    await openMapping(MAPPING_BOOK);
    const select = () => within(rowOf("Property")).getByRole("combobox") as HTMLSelectElement;
    expect(select().selectedOptions[0].textContent).toBe("Assets:Property");

    await userEventInstance.selectOptions(select(), "gc-savings");
    expect(screen.getByText(CONFIRM_TEXT)).toBeTruthy();
    await userEventInstance.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(async () => expect(await guidOf(acc.id)).toBe("gc-savings"));

    await userEventInstance.selectOptions(select(), "gc-property");
    await userEventInstance.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(async () => expect(await guidOf(acc.id)).toBe("gc-property"));
  });

  it("lists the account and category targets in full_path order regardless of guid order", async () => {
    await t.repos.accounts.insert({ name: "Sorted Acct", kind: "checking" });
    await t.repos.categories.insert({ name: "Sorted Cat" });
    await openMapping([
      gcAcct("gc-a", "BANK", "Assets:Zeta"),
      gcAcct("gc-b", "BANK", "Assets:Alpha"),
      gcAcct("gc-c", "EXPENSE", "Expenses:Zulu"),
      gcAcct("gc-d", "EXPENSE", "Expenses:Apple"),
    ]);
    const labels = (name: string) =>
      Array.from((within(rowOf(name)).getByRole("combobox") as HTMLSelectElement).options).map(
        (o) => o.textContent,
      );
    expect(labels("Sorted Acct")).toEqual(["— unmapped —", "Assets:Alpha", "Assets:Zeta"]);
    expect(labels("Sorted Cat")).toEqual(["— unmapped —", "Expenses:Apple", "Expenses:Zulu"]);
  });

  it("adds 'This can't be undone here.' only when the current link is not an offered target", async () => {
    await t.repos.accounts.insert({
      name: "Brokerage",
      kind: "checking",
      gnucash_guid: "gc-brokerage",
    });
    await t.repos.accounts.insert({
      name: "Checking X",
      kind: "checking",
      gnucash_guid: "gc-checking",
    });
    await openMapping(MAPPING_BOOK);
    const undone = `${CONFIRM_TEXT} This can't be undone here.`;

    await userEventInstance.click(
      within(rowOf("Brokerage")).getByRole("button", { name: /^Clear link for/ }),
    );
    expect(within(screen.getByRole("dialog")).getByText(undone)).toBeTruthy();
    await userEventInstance.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }),
    );

    await userEventInstance.click(
      within(rowOf("Checking X")).getByRole("button", { name: /^Clear link for/ }),
    );
    expect(within(screen.getByRole("dialog")).getByText(CONFIRM_TEXT)).toBeTruthy();
    expect(screen.queryByText(undone)).toBeNull();
  });

  it("confirms before the Clear button removes a link; Cancel keeps it, Continue clears it", async () => {
    const acc = await t.repos.accounts.insert({
      name: "Checking X",
      kind: "checking",
      gnucash_guid: "gc-checking",
    });
    await openMapping(MAPPING_BOOK);

    await userEventInstance.click(
      within(rowOf("Checking X")).getByRole("button", { name: /^Clear link for/ }),
    );
    expect(within(screen.getByRole("dialog")).getByText(CONFIRM_TEXT)).toBeTruthy();
    expect(await guidOf(acc.id)).toBe("gc-checking");
    await userEventInstance.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }),
    );
    expect(screen.queryByText(CONFIRM_TEXT)).toBeNull();
    expect(await guidOf(acc.id)).toBe("gc-checking");

    await userEventInstance.click(
      within(rowOf("Checking X")).getByRole("button", { name: /^Clear link for/ }),
    );
    await userEventInstance.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Continue" }),
    );
    await waitFor(async () => expect(await guidOf(acc.id)).toBeNull());
    expect(screen.queryByText(CONFIRM_TEXT)).toBeNull();
  });

  it("confirms before choosing '— unmapped —'; Cancel keeps the link, Continue clears it", async () => {
    const acc = await t.repos.accounts.insert({
      name: "Checking X",
      kind: "checking",
      gnucash_guid: "gc-checking",
    });
    await openMapping(MAPPING_BOOK);
    const select = () => within(rowOf("Checking X")).getByRole("combobox") as HTMLSelectElement;

    await userEventInstance.selectOptions(select(), "— unmapped —");
    expect(screen.getByText(CONFIRM_TEXT)).toBeTruthy();
    expect(await guidOf(acc.id)).toBe("gc-checking");
    await userEventInstance.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await guidOf(acc.id)).toBe("gc-checking");
    expect(select().value).toBe("gc-checking");

    await userEventInstance.selectOptions(select(), "— unmapped —");
    await userEventInstance.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(async () => expect(await guidOf(acc.id)).toBeNull());
  });

  it("confirms before choosing a different target; Cancel keeps the link, Continue replaces it", async () => {
    const acc = await t.repos.accounts.insert({
      name: "Checking X",
      kind: "checking",
      gnucash_guid: "gc-checking",
    });
    await openMapping(MAPPING_BOOK);
    const select = () => within(rowOf("Checking X")).getByRole("combobox") as HTMLSelectElement;

    await userEventInstance.selectOptions(select(), "gc-savings");
    expect(screen.getByText(CONFIRM_TEXT)).toBeTruthy();
    expect(await guidOf(acc.id)).toBe("gc-checking");
    await userEventInstance.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await guidOf(acc.id)).toBe("gc-checking");

    await userEventInstance.selectOptions(select(), "gc-savings");
    await userEventInstance.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(async () => expect(await guidOf(acc.id)).toBe("gc-savings"));
  });

  it("setting a link on an unlinked row needs no confirmation", async () => {
    const acc = await t.repos.accounts.insert({ name: "Fresh", kind: "checking" });
    await openMapping(MAPPING_BOOK);
    await userEventInstance.selectOptions(
      within(rowOf("Fresh")).getByRole("combobox"),
      "gc-savings",
    );
    await waitFor(async () => expect(await guidOf(acc.id)).toBe("gc-savings"));
    expect(screen.queryByText(CONFIRM_TEXT)).toBeNull();
  });

  it("confirms before clearing the link of a closed account", async () => {
    const acc = await t.repos.accounts.insert({
      name: "Old Checking",
      kind: "checking",
      gnucash_guid: "gc-checking",
    });
    await t.repos.ledger.archiveAccount(acc.id);
    await openMapping(MAPPING_BOOK);

    await userEventInstance.click(
      within(rowOf("Old Checking (closed)")).getByRole("button", { name: /^Clear link for/ }),
    );
    expect(screen.getByText(CONFIRM_TEXT)).toBeTruthy();
    expect(await guidOf(acc.id)).toBe("gc-checking");
    await userEventInstance.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await guidOf(acc.id)).toBe("gc-checking");
  });

  it("still lists a closed account in the mapping table, marked (closed)", async () => {
    const acc = await t.repos.accounts.insert({
      name: "Old Savings",
      kind: "checking",
      gnucash_guid: "gc-checking",
    });
    await t.repos.ledger.archiveAccount(acc.id);
    await openMapping(MAPPING_BOOK);
    expect(
      within(rowOf("Old Savings (closed)")).getByRole("button", { name: /^Clear link for/ }),
    ).toBeTruthy();
  });

  it("does not list placeholder, INCOME or ROOT GnuCash accounts as unmapped", async () => {
    await openMapping([
      gcAcct("gc-root", "ROOT", ""),
      gcAcct("gc-parent", "BANK", "Assets", { placeholder: true }),
      gcAcct("gc-income", "INCOME", "Income:Salary"),
      gcAcct("gc-free", "BANK", "Assets:Free"),
    ]);
    const warning = screen.getByText(/^Unmapped GnuCash accounts:/);
    expect(warning.textContent).toBe("Unmapped GnuCash accounts: Assets:Free");
  });

  it("never renders a row for the ROOT account in the account tree", async () => {
    await openMapping([
      gcAcct("gc-root", "ROOT", ""),
      gcAcct("gc-assets", "ASSET", "Assets", { parent_guid: "gc-root", placeholder: true }),
      gcAcct("gc-liab", "LIABILITY", "Liabilities", { parent_guid: "gc-root", placeholder: true }),
    ]);
    const tree = screen.getByRole("group", { name: "GnuCash accounts" });
    const topLevel = Array.from(tree.querySelectorAll(":scope > ul > li"));
    expect(topLevel.map((el) => el.textContent)).toEqual(["Assets", "Liabilities"]);
  });

  it("shows the book path on the Link tab for an XML book and on the Full import tab", async () => {
    gnucashProbeBookMock.mockResolvedValue({ status: "xml" });
    render(<GnuCashSetupSection repos={t.repos} />);
    await screen.findByText(/XML book linked — use Full import/);
    expect(screen.getByText("/tmp/fixture-book.gnucash")).toBeTruthy();
    cleanup();
    render(panelElement(t));
    await choose(userEventInstance, "Full import");
    expect(screen.getByText("Book: /tmp/fixture-book.gnucash")).toBeTruthy();
  });

  it("asks in a modal dialog with the unchanged wording", async () => {
    await openFullImport(await richScenario());
    await loadBook();
    expect(screen.queryByRole("dialog")).toBeNull();
    await userEventInstance.click(screen.getByRole("button", { name: "Back up and import" }));
    const dialog = screen.getByRole("dialog", { name: "Back up and import" });
    expect(
      within(dialog).getByText(
        "This backs up your fin-app book, then imports the reviewed items. Continue?",
      ),
    ).toBeTruthy();
    await userEventInstance.click(within(dialog).getByRole("button", { name: "Confirm" }));
    await screen.findByText(/^Imported /);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows the Go to Link book action when nothing is linked and it calls back", async () => {
    // The panel always links its book first; the tab's own action is checked directly.
    const onOpenLink = vi.fn();
    render(<FullImportTab full={{} as FullImportState} bookPath={null} onOpenLink={onOpenLink} />);
    await userEventInstance.click(screen.getByRole("button", { name: "Go to Link book" }));
    expect(onOpenLink).toHaveBeenCalledTimes(1);
  });

  it("shows the loading spinner while the book is read and the result as a status", async () => {
    let release: (book: GnucashBook) => void = () => {};
    gnucashReadBookMock.mockReturnValue(
      new Promise<GnucashBook>((resolveBook) => {
        release = resolveBook;
      }),
    );
    await openFullImport();
    await userEventInstance.click(screen.getByRole("button", { name: "Load book" }));
    expect(await screen.findByRole("button", { name: "Loading book…" })).toBeTruthy();
    expect(screen.getByText("Reading book…")).toBeTruthy();
    release(await richScenario());
    await screen.findByRole("heading", { name: "Preview" });
    await startImport();
    const result = await screen.findByText(/^Imported /);
    expect(result.closest('[role="status"]')).toBeTruthy();
  });

  it("counts payees from the current overlap decisions and updates when one is switched", async () => {
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const groceries = await t.repos.categories.insert({ name: "Groceries" });
    const acme = await t.repos.payees.insert({ name: "Acme Market" });
    await t.repos.payments.insert({
      payee_id: acme.id,
      account_id: checking.id,
      category_id: groceries.id,
      date: "2024-03-10",
      amount_cents: 2500,
      source: "manual",
    });
    await openFullImport(
      makeBook(
        [bookAcct("Checking", "BANK"), bookAcct("Groceries", "EXPENSE")],
        [bookTxn("t-overlap", "2024-03-12", "Fresh Vendor", "Checking", "Groceries", 2500)],
      ),
    );
    await loadBook();
    expect(screen.getByText("Payees to create: 0")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Payees to create" })).toBeNull();

    const overlapRow = screen.getByText("2024-03-12").closest("tr") as HTMLElement;
    await userEventInstance.selectOptions(within(overlapRow).getByRole("combobox"), "import");
    expect(screen.getByText("Payees to create: 1")).toBeTruthy();
    const list = screen.getByRole("heading", { name: "Payees to create" }).closest("section")!;
    expect(within(list).getByText("Fresh Vendor")).toBeTruthy();

    await userEventInstance.selectOptions(within(overlapRow).getByRole("combobox"), "link");
    expect(screen.getByText("Payees to create: 0")).toBeTruthy();
  });

  it("disables Back up and import and takes no backup when there is nothing to write", async () => {
    await openFullImport(makeBook([]));
    await loadBook();
    expect(screen.getByText("Nothing to import — this book is already up to date.")).toBeTruthy();
    const button = screen.getByRole("button", { name: "Back up and import" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await userEventInstance.click(button);
    expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
    expect(backupNowMock).not.toHaveBeenCalled();
  });

  it("warns when Create new would duplicate a same-named fin-app account", async () => {
    await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    await openFullImport(makeBook([bookAcct("Checking", "BANK")]));
    await loadBook();
    const warning =
      "fin-app already has an account named “Checking” — Create new adds a second one.";
    expect(screen.queryByText(warning)).toBeNull();

    const select = () =>
      screen.getByRole("combobox", { name: "Match for Checking" }) as HTMLSelectElement;
    await userEventInstance.selectOptions(select(), "create");
    await screen.findByText(warning);
  });

  it("lists a closed candidate last, labelled (closed), and choosing it matches", async () => {
    const old = await t.repos.accounts.insert({ name: "Visa", kind: "credit", last4: "4417" });
    await t.repos.accounts.archive(old.id);
    await t.repos.accounts.insert({ name: "Spare", kind: "credit" });
    await openFullImport(makeBook([bookAcct("Visa 4417", "CREDIT")]));
    await loadBook();
    const select = () =>
      screen.getByRole("combobox", { name: "Match for Visa 4417" }) as HTMLSelectElement;
    expect(Array.from(select().options).map((o) => o.textContent)).toEqual([
      "Spare",
      "Visa (closed)",
      "Create new",
    ]);
    await userEventInstance.selectOptions(select(), String(old.id));
    await waitFor(() => expect(select().value).toBe(String(old.id)));
  });

  it("warns about a closed look-alike on Create new and clears once it is chosen", async () => {
    const old = await t.repos.accounts.insert({ name: "Visa", kind: "credit", last4: "4417" });
    await t.repos.accounts.archive(old.id);
    await openFullImport(makeBook([bookAcct("Visa 4417", "CREDIT")]));
    await loadBook();
    const warning =
      "A closed fin-app account “Visa” exists — its payments won't be checked for duplicates unless you choose it above.";
    await screen.findByText(warning);
    await userEventInstance.selectOptions(
      screen.getByRole("combobox", { name: "Match for Visa 4417" }),
      String(old.id),
    );
    await waitFor(() => expect(screen.queryByText(warning)).toBeNull());
  });

  it("does not fire the duplicate-name warning for a closed same-name candidate", async () => {
    const old = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    await t.repos.accounts.archive(old.id);
    await openFullImport(makeBook([bookAcct("Checking", "BANK")]));
    await loadBook();
    await screen.findByText(
      "A closed fin-app account “Checking” exists — its payments won't be checked for duplicates unless you choose it above.",
    );
    expect(screen.queryByText(/already has an account named/)).toBeNull();
  });

  it("says where a re-parented created account will go", async () => {
    const assetRoot = (await t.repos.ledger.listAccounts()).find(
      (a) => a.system_role === "root_asset",
    )!;
    await openFullImport(
      makeBook([
        bookAcct("Expenses", "EXPENSE", { placeholder: true }),
        bookAcct("Expenses:Wallet", "CASH"),
      ]),
    );
    await loadBook();
    expect(
      screen.getByText(`Expenses:Wallet — parent: top level [re-parented under ${assetRoot.name}]`),
    ).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Link states, import review decisions, mapping errors (PS1 inventory rows)
// ---------------------------------------------------------------------------

describe("GnuCash link, mapping and date-range import review", () => {
  let t: TestDb;
  let fixture: ReaderFixture;
  const user = () => userEvent.setup();

  beforeEach(() => {
    fixture = loadFixture();
    t = openTestDb();
    for (const m of [
      loadGnucashBookStateMock,
      updateGnucashBookStateMock,
      gnucashProbeBookMock,
      gnucashListAccountsMock,
      gnucashListTransactionsMock,
    ]) {
      m.mockReset();
    }
    loadGnucashBookStateMock.mockResolvedValue(linkedBookState());
    updateGnucashBookStateMock.mockImplementation(async (patch) => ({
      ...linkedBookState(),
      ...patch,
    }));
    gnucashProbeBookMock.mockResolvedValue(fixture.probe);
    gnucashListAccountsMock.mockResolvedValue(fixture.accounts);
    gnucashListTransactionsMock.mockResolvedValue(fixture.transactionList);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    t.close();
  });

  async function renderPage(props: Partial<GnuCashSetupSectionProps> = {}) {
    await renderSetup(t, props);
  }

  const split = (guid: string, account: string, cents: number) => ({
    split_guid: guid,
    account_guid: account,
    memo: "",
    value_cents: cents,
  });

  /** One new, one updated, one merge candidate and one unmappable transaction. */
  async function reviewScenario() {
    const checkingId = (
      await t.repos.accounts.insert({
        name: "Checking",
        kind: "checking",
        gnucash_guid: CHECKING_GUID,
      })
    ).id;
    const electricId = (
      await t.repos.categories.insert({ name: "Electric", gnucash_guid: ELECTRIC_GUID })
    ).id;
    const payeeId = (await t.repos.payees.insert({ name: "Existing Payee" })).id;
    await t.repos.payments.insert({
      payee_id: payeeId,
      account_id: checkingId,
      category_id: electricId,
      date: "2026-03-10",
      amount_cents: 4858,
      source: "gnucash",
      external_ref: "review-updated",
      memo: "Existing",
    });
    await t.repos.payments.insert({
      payee_id: payeeId,
      account_id: checkingId,
      category_id: electricId,
      date: "2026-03-12",
      amount_cents: 2500,
      source: "manual",
    });
    const txn = (guid: string, date: string, description: string, fund: string, cents: number) => ({
      txn_guid: guid,
      post_date: date,
      description,
      splits: [split(`${guid}-f`, fund, -cents), split(`${guid}-e`, ELECTRIC_GUID, cents)],
    });
    gnucashListTransactionsMock.mockResolvedValue({
      transactions: [
        txn("review-new", "2026-03-15", "Existing Payee", CHECKING_GUID, 123456),
        txn("review-updated", "2026-03-10", "Existing", CHECKING_GUID, 5000),
        txn("review-merge", "2026-03-12", "Existing Payee", CHECKING_GUID, 2500),
        txn("review-unmapped", "2026-03-20", "No mapping", "missing-funding-guid", 100),
      ],
      errors: [],
    } satisfies GnucashTransactionList);
  }

  async function planReview(u: ReturnType<typeof userEvent.setup>) {
    await reviewScenario();
    await openDateRange(t, u);
    await u.click(screen.getByRole("button", { name: "Plan import" }));
    await screen.findByRole("heading", { name: /^New \(1\)$/ });
  }

  it("shows the linked book facts: path, schema version, account count and last import", async () => {
    loadGnucashBookStateMock.mockResolvedValue({
      ...linkedBookState(),
      lastImportAt: "2026-01-02T03:04:05.000Z",
    });
    await renderPage();
    const facts = await screen.findByRole("heading", { name: "Linked book" });
    const card = facts.closest("section") as HTMLElement;
    expect(await within(card).findByText("/tmp/fixture-book.gnucash")).toBeTruthy();
    expect(await within(card).findByText(String(fixture.probe.schemaVersion))).toBeTruthy();
    expect(await within(card).findByText(String(fixture.accounts.length))).toBeTruthy();
    expect(await within(card).findByText("2026-01-02T03:04:05.000Z")).toBeTruthy();
  });

  it("offers an empty state and a blocking reason when no book is linked", async () => {
    loadGnucashBookStateMock.mockResolvedValue({
      bookPath: null,
      importAccountGuids: [],
      lastImportAt: null,
    });
    const u = user();
    await renderPage();
    await screen.findByText("No GnuCash book linked");
    await clickTab(u, "Account mapping");
    expect(
      screen.getByText("Link a GnuCash sqlite3 book before using mapping or import."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Re-link book" })).toBeTruthy();
  });

  it.each([
    [
      { status: "unknown-schema", detail: "v99" },
      /Unsupported GnuCash schema \(v99\)\. Re-save the book in GnuCash with GnuCash-Resave/,
    ],
    [
      { status: "unreadable", detail: "bad header" },
      /Could not read the selected file: bad header/,
    ],
    [{ status: "unreadable", detail: "" }, /^Could not read the selected file\.$/],
    [{ status: "missing" }, /^The selected GnuCash book file could not be found\.$/],
  ])(
    "reports a chosen book that cannot be linked (%j) as an alert without linking",
    async (probe, message) => {
      const u = user();
      gnucashProbeBookMock.mockResolvedValue(probe);
      loadGnucashBookStateMock.mockResolvedValue({
        bookPath: null,
        importAccountGuids: [],
        lastImportAt: null,
      });
      await renderPage({ pickBookPath: async () => "/tmp/other.gnucash" });
      await u.click(await screen.findByRole("button", { name: "Choose / re-link book" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toMatch(message);
      expect(updateGnucashBookStateMock).not.toHaveBeenCalled();
    },
  );

  it("links a sqlite3 book and announces success as a status", async () => {
    const u = user();
    loadGnucashBookStateMock.mockResolvedValue({
      bookPath: null,
      importAccountGuids: [],
      lastImportAt: null,
    });
    await renderPage({ pickBookPath: async () => "/tmp/fixture-book.gnucash" });
    await u.click(await screen.findByRole("button", { name: "Choose / re-link book" }));
    const notice = await screen.findByText("GnuCash book linked successfully.");
    expect(notice.closest('[role="status"]')).toBeTruthy();
    expect(updateGnucashBookStateMock).toHaveBeenCalledWith({
      bookPath: "/tmp/fixture-book.gnucash",
    });
  });

  it("shows a picker failure as an alert", async () => {
    const u = user();
    await renderPage({
      pickBookPath: async () => {
        throw new Error("picker exploded");
      },
    });
    await u.click(await screen.findByRole("button", { name: "Choose / re-link book" }));
    expect((await screen.findByRole("alert")).textContent).toBe("picker exploded");
  });

  it("shows the probe failure of an unsupported linked book on Link book and the date-range import", async () => {
    const u = user();
    gnucashProbeBookMock.mockResolvedValue({ status: "unknown-schema", detail: "v99" });
    await renderPage();
    const message = (await screen.findByRole("alert")).textContent ?? "";
    expect(message).toMatch(/unsupported schema \(v99\)\. Re-save the book in GnuCash/);
    cleanup();
    render(panelElement(t));
    await choose(u, "Import a date range");
    expect(screen.getByText(message)).toBeTruthy();
  });

  it("the blocked panel's Re-link book opens the picker and returns to the Link tab", async () => {
    const u = user();
    const pickBookPath = vi.fn(async () => null);
    gnucashProbeBookMock.mockResolvedValue({ status: "missing" });
    await renderPage({ pickBookPath });
    await clickTab(u, "Account mapping");
    await u.click(screen.getByRole("button", { name: "Re-link book" }));
    expect(pickBookPath).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("tab", { name: "Link book", selected: true })).toBeTruthy();
  });

  it("shows a mapping load failure as an alert and no tables", async () => {
    const u = user();
    vi.spyOn(t.repos.accounts, "list").mockRejectedValue(new Error("accounts unavailable"));
    await renderPage();
    await clickTab(u, "Account mapping");
    expect((await screen.findByRole("alert")).textContent).toBe("accounts unavailable");
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("labels each mapping select and shows a mapping conflict as an alert", async () => {
    const u = user();
    await t.repos.accounts.insert({
      name: "Linked One",
      kind: "checking",
      gnucash_guid: CHECKING_GUID,
    });
    const other = await t.repos.accounts.insert({ name: "Other", kind: "checking" });
    await renderPage();
    await clickTab(u, "Account mapping");
    await screen.findByRole("heading", { name: "Fin-app accounts" });
    expect(
      screen.getByRole("combobox", { name: "Mapped GnuCash account for Linked One" }),
    ).toBeTruthy();
    await u.selectOptions(
      screen.getByRole("combobox", { name: "Mapped GnuCash account for Other" }),
      CHECKING_GUID,
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent?.length).toBeGreaterThan(0);
    expect((await t.repos.accounts.get(other.id))?.gnucash_guid ?? null).toBeNull();
  });

  it("maps a first-time link without asking to confirm, and asks only when a link exists", async () => {
    const u = user();
    const VISA_GUID = "a0000000000000000000000000000004";
    const fresh = await t.repos.accounts.insert({ name: "Fresh One", kind: "checking" });
    const linked = await t.repos.accounts.insert({
      name: "Linked Two",
      kind: "checking",
      gnucash_guid: CHECKING_GUID,
    });
    await renderPage();
    await clickTab(u, "Account mapping");
    await screen.findByRole("heading", { name: "Fin-app accounts" });
    await u.selectOptions(
      screen.getByRole("combobox", { name: "Mapped GnuCash account for Fresh One" }),
      VISA_GUID,
    );
    await waitFor(async () => {
      expect((await t.repos.accounts.get(fresh.id))?.gnucash_guid).toBe(VISA_GUID);
    });
    expect(screen.queryByText("Confirm link change")).toBeNull();
    // true positive: clearing an existing link does ask first
    await u.click(screen.getByRole("button", { name: "Clear link for Linked Two" }));
    expect(await screen.findByText("Confirm link change")).toBeTruthy();
    expect((await t.repos.accounts.get(linked.id))?.gnucash_guid).toBe(CHECKING_GUID);
  });

  it("maps a category through its suggestion", async () => {
    const u = user();
    const category = await t.repos.categories.insert({ name: "Electric" });
    await renderPage();
    await clickTab(u, "Account mapping");
    await screen.findByRole("heading", { name: "Category suggestions" });
    await u.click(screen.getByRole("button", { name: "Apply mapping for Electric" }));
    await waitFor(async () => {
      expect((await t.repos.categories.get(category.id))?.gnucash_guid).toBe(ELECTRIC_GUID);
    });
  });

  it("persists the import account selection and plans with the chosen date window", async () => {
    const u = user();
    loadGnucashBookStateMock.mockResolvedValue(linkedBookState([]));
    await openDateRange(t, u);
    await u.click(await screen.findByRole("checkbox", { name: "Assets:Checking …9002" }));
    expect(updateGnucashBookStateMock).toHaveBeenCalledWith({
      importAccountGuids: [CHECKING_GUID],
    });
    const from = screen.getByLabelText("Import from date");
    await u.clear(from);
    await u.type(from, "2026-02-01");
    const to = screen.getByLabelText("Import to date");
    await u.clear(to);
    await u.type(to, "2026-02-28");
    await u.click(screen.getByRole("button", { name: "Plan import" }));
    await waitFor(() =>
      expect(gnucashListTransactionsMock).toHaveBeenCalledWith(
        "/tmp/fixture-book.gnucash",
        [CHECKING_GUID],
        "2026-02-01",
        "2026-02-28",
      ),
    );
  });

  it("lets either date move past the other and checks the order only when planning", async () => {
    const u = user();
    loadGnucashBookStateMock.mockResolvedValue(linkedBookState([]));
    await openDateRange(t, u);
    await u.click(await screen.findByRole("checkbox", { name: "Assets:Checking …9002" }));
    const from = screen.getByLabelText("Import from date") as HTMLInputElement;
    const to = screen.getByLabelText("Import to date") as HTMLInputElement;
    await u.clear(to);
    await u.type(to, "2026-01-31");
    await u.clear(from);
    await u.type(from, "2026-03-01");
    await u.tab();
    expect(from.value).toBe("2026-03-01"); // not reverted by a bound
    await u.click(screen.getByRole("button", { name: "Plan import" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The From date must be on or before the To date.",
    );
    expect(gnucashListTransactionsMock).not.toHaveBeenCalled();

    await u.clear(to);
    await u.type(to, "2026-03-31");
    await u.click(screen.getByRole("button", { name: "Plan import" }));
    await waitFor(() =>
      expect(gnucashListTransactionsMock).toHaveBeenCalledWith(
        "/tmp/fixture-book.gnucash",
        [CHECKING_GUID],
        "2026-03-01",
        "2026-03-31",
      ),
    );
  });

  it("shows a planning failure as an alert and stays on the setup step", async () => {
    const u = user();
    gnucashListTransactionsMock.mockRejectedValue(new Error("cannot list transactions"));
    await openDateRange(t, u);
    await u.click(screen.getByRole("button", { name: "Plan import" }));
    expect((await screen.findByRole("alert")).textContent).toBe("cannot list transactions");
    expect(screen.getByRole("button", { name: "Plan import" })).toBeTruthy();
  });

  it("shows an empty state when the plan has nothing to review", async () => {
    const u = user();
    gnucashListTransactionsMock.mockResolvedValue({ transactions: [], errors: [] });
    await openDateRange(t, u);
    await u.click(screen.getByRole("button", { name: "Plan import" }));
    await screen.findByText("Nothing to review");
    await u.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("button", { name: "Plan import" })).toBeTruthy();
  });

  it("formats review amounts as money and lists update diffs", async () => {
    const u = user();
    await planReview(u);
    const newRow = screen.getByText("2026-03-15").closest("tr") as HTMLElement;
    expect(within(newRow).getByText("$1,234.56")).toBeTruthy();
    expect(screen.getByText(/^amount_cents: \$48\.58 → \$50\.00$/)).toBeTruthy();
    expect(screen.getByRole("table", { name: "Unmappable transactions" })).toBeTruthy();
  });

  it("commits an approved update and reports the payment(s) updated count", async () => {
    const u = user();
    await planReview(u);
    const approve = screen.getByRole("button", { name: "Approve update review-updated" });
    expect(approve.getAttribute("aria-pressed")).toBe("false");
    await u.click(approve);
    expect(approve.getAttribute("aria-pressed")).toBe("true");
    await u.click(screen.getByRole("button", { name: "Commit import" }));
    const status = await screen.findByText(/^Import complete:/);
    expect(status.textContent).toContain("1 payment(s) updated");
    expect(status.closest('[role="status"]')).toBeTruthy();
    const [row] = await t.db.select<{ amount_cents: number }>(
      `SELECT s.amount_cents AS amount_cents FROM transactions t
         JOIN splits s ON s.transaction_id = t.id
        WHERE t.external_ref = 'review-updated' ORDER BY s.amount_cents DESC`,
    );
    expect(row.amount_cents).toBe(5000);
  });

  it("Reject undoes an approval and nothing is updated on commit", async () => {
    const u = user();
    await planReview(u);
    const approve = screen.getByRole("button", { name: "Approve update review-updated" });
    await u.click(approve);
    await u.click(screen.getByRole("button", { name: "Reject update review-updated" }));
    expect(approve.getAttribute("aria-pressed")).toBe("false");
    await u.click(screen.getByRole("button", { name: "Commit import" }));
    const status = await screen.findByText(/^Import complete:/);
    expect(status.textContent).not.toContain("payment(s) updated");
  });

  it("approves and rejects a merge candidate", async () => {
    const u = user();
    await planReview(u);
    const approve = screen.getByRole("button", { name: "Approve merge review-merge" });
    await u.click(approve);
    expect(approve.getAttribute("aria-pressed")).toBe("true");
    await u.click(screen.getByRole("button", { name: "Reject merge review-merge" }));
    expect(approve.getAttribute("aria-pressed")).toBe("false");
    await u.click(approve);
    await u.click(screen.getByRole("button", { name: "Commit import" }));
    const status = await screen.findByText(/^Import complete:/);
    expect(status.textContent).toContain("1 merged");
  });

  it("Back returns from the review to the setup step", async () => {
    const u = user();
    await planReview(u);
    await u.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("button", { name: "Plan import" })).toBeTruthy();
  });

  it("selects an existing payee for a suggested new payee instead of creating one", async () => {
    const u = user();
    const existing = await t.repos.payees.insert({ name: "Pick Me" });
    await t.repos.accounts.insert({
      name: "Checking",
      kind: "checking",
      gnucash_guid: CHECKING_GUID,
    });
    await t.repos.categories.insert({ name: "Groceries", gnucash_guid: GROCERIES_GUID });
    gnucashListTransactionsMock.mockResolvedValue({
      transactions: [
        {
          txn_guid: "payee-pick",
          post_date: "2026-04-01",
          description: "Totally New Vendor",
          splits: [split("p1", CHECKING_GUID, -500), split("p2", GROCERIES_GUID, 500)],
        },
      ],
      errors: [],
    });
    await openDateRange(t, u);
    await u.click(screen.getByRole("button", { name: "Plan import" }));
    await screen.findByText("Suggested: Totally New Vendor");
    const before = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM payees");
    await u.selectOptions(
      screen.getByRole("combobox", { name: "Existing payee for payee-pick" }),
      String(existing.id),
    );
    await waitFor(() => expect(screen.queryByText(/Confirm or select a payee/)).toBeNull());
    expect(await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM payees")).toEqual(before);
    expect(
      (screen.getByRole("button", { name: "Commit import" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });
});

describe("GnuCash messages and dismissable errors", () => {
  let t: TestDb;
  let fixture: ReaderFixture;
  const user = () => userEvent.setup();

  function deferred<T>() {
    let resolve: (value: T) => void = () => {};
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  const settle = () =>
    act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });

  beforeEach(() => {
    fixture = loadFixture();
    t = openTestDb();
    for (const m of [
      loadGnucashBookStateMock,
      updateGnucashBookStateMock,
      gnucashProbeBookMock,
      gnucashListAccountsMock,
      gnucashListTransactionsMock,
      gnucashReadBookMock,
      backupNowMock,
      loadSettingsMock,
    ]) {
      m.mockReset();
    }
    commitHook.override = null;
    loadGnucashBookStateMock.mockResolvedValue(linkedBookState());
    updateGnucashBookStateMock.mockImplementation(async (patch) => ({
      ...linkedBookState(),
      ...patch,
    }));
    gnucashProbeBookMock.mockResolvedValue(fixture.probe);
    gnucashListAccountsMock.mockResolvedValue(fixture.accounts);
    gnucashListTransactionsMock.mockResolvedValue(fixture.transactionList);
    gnucashReadBookMock.mockResolvedValue(makeBook([bookAcct("Savings", "BANK")]));
    backupNowMock.mockResolvedValue({ fileName: "b", path: "/b", createdAt: "x", sizeBytes: 1 });
    loadSettingsMock.mockResolvedValue({
      bookPath: null,
      defaultYear: null,
      backups: { enabled: true, retention: 7, intervalDays: 7, lastBackupAt: null },
    });
  });

  afterEach(() => {
    cleanup();
    commitHook.override = null;
    t.close();
  });

  async function renderStrict(props: Partial<GnuCashSetupSectionProps> = {}) {
    render(
      <StrictMode>
        <GnuCashSetupSection repos={t.repos} {...props} />
      </StrictMode>,
    );
    await screen.findByRole("tablist", { name: "GnuCash setup" });
  }

  async function renderStrictPanel(u: ReturnType<typeof userEvent.setup>, choice: "Full import") {
    render(<StrictMode>{panelElement(t)}</StrictMode>);
    await choose(u, choice);
  }

  it("closes the Link book error with its Dismiss button", async () => {
    const u = user();
    loadGnucashBookStateMock.mockRejectedValue(new Error("Book state unreadable."));
    await renderStrict();
    await screen.findByText("Book state unreadable.");
    await u.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Book state unreadable.")).toBeNull();
    expect(screen.queryByText("Loading linked book…")).toBeNull();
  });

  it("closes the Full import error with its Dismiss button", async () => {
    const u = user();
    gnucashReadBookMock.mockRejectedValue(new Error("Book read failed."));
    await renderStrictPanel(u, "Full import");
    await u.click(screen.getByRole("button", { name: "Load book" }));
    await screen.findByText("Book read failed.");
    await u.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Book read failed.")).toBeNull();
  });

  it("closes the Import error with its Dismiss button", async () => {
    const u = user();
    gnucashListTransactionsMock.mockRejectedValue(new Error("Listing failed."));
    await openDateRange(t, u, {}, true);
    await u.click(screen.getByRole("button", { name: "Plan import" }));
    await screen.findByText("Listing failed.");
    await u.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Listing failed.")).toBeNull();
  });

  it("shows a Link message set while the tab is hidden once, under StrictMode", async () => {
    const u = user();
    const pick = deferred<string | null>();
    await renderStrict({ pickBookPath: () => pick.promise });
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Choose / re-link book" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    await u.click(screen.getByRole("button", { name: "Choose / re-link book" }));
    await clickTab(u, "Account mapping");
    expect(screen.queryByText("GnuCash book linked successfully.")).toBeNull();
    pick.resolve("/tmp/other-book.gnucash");
    await u.click(await screen.findByRole("button", { name: "Use this book" }));
    await waitFor(() =>
      expect(gnucashListAccountsMock).toHaveBeenCalledWith("/tmp/other-book.gnucash"),
    );
    await settle();
    await clickTab(u, "Link book");
    expect(screen.getByText("GnuCash book linked successfully.")).toBeTruthy();
    await clickTab(u, "Account mapping");
    await clickTab(u, "Link book");
    expect(screen.queryByText("GnuCash book linked successfully.")).toBeNull();
  });

  it("keeps a shown Link message when its own tab is chosen again", async () => {
    const u = user();
    await renderStrict({ pickBookPath: async () => "/tmp/other-book.gnucash" });
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Choose / re-link book" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    await u.click(screen.getByRole("button", { name: "Choose / re-link book" }));
    await u.click(await screen.findByRole("button", { name: "Use this book" }));
    await screen.findByText("GnuCash book linked successfully.");
    await clickTab(u, "Link book");
    expect(screen.getByText("GnuCash book linked successfully.")).toBeTruthy();
  });

  it("shows a Full import result set while the other choice is shown once, under StrictMode", async () => {
    const u = user();
    const backup = deferred<unknown>();
    backupNowMock.mockReturnValue(backup.promise);
    await renderStrictPanel(u, "Full import");
    await u.click(screen.getByRole("button", { name: "Load book" }));
    await screen.findByRole("heading", { name: "Preview" });
    await u.click(screen.getByRole("button", { name: "Back up and import" }));
    await u.click(screen.getByRole("button", { name: "Confirm" }));
    await choose(u, "Import a date range");
    backup.resolve({ fileName: "b", path: "/b", createdAt: "x", sizeBytes: 1 });
    await settle();
    await choose(u, "Full import");
    expect(screen.getByText(/^Imported /)).toBeTruthy();
    await choose(u, "Import a date range");
    await choose(u, "Full import");
    expect(screen.queryByText(/^Imported /)).toBeNull();
  });

  it("shows an Import status set while the other choice is shown once, under StrictMode", async () => {
    const u = user();
    const commit = deferred<unknown>();
    commitHook.override = () => commit.promise;
    await openDateRange(t, u, {}, true);
    await u.click(await screen.findByRole("button", { name: "Plan import" }));
    await u.click(await screen.findByRole("button", { name: "Commit import" }));
    await choose(u, "Full import");
    commit.resolve({ inserted: 1, merged: 0, skipped: 0 });
    await settle();
    await choose(u, "Import a date range");
    expect(await screen.findByText(/^Import complete:/)).toBeTruthy();
    await choose(u, "Full import");
    await choose(u, "Import a date range");
    expect(screen.queryByText(/^Import complete:/)).toBeNull();
  });
});

describe("GnuCashImportPanel book choice, settings link and stages", () => {
  let t: TestDb;
  let fixture: ReaderFixture;
  const user = () => userEvent.setup();
  const OTHER_PATH = "/tmp/other-book.gnucash";

  beforeEach(() => {
    fixture = loadFixture();
    t = openTestDb();
    for (const m of [
      loadGnucashBookStateMock,
      updateGnucashBookStateMock,
      gnucashProbeBookMock,
      gnucashListAccountsMock,
      gnucashListTransactionsMock,
      gnucashReadBookMock,
      backupNowMock,
      loadSettingsMock,
    ]) {
      m.mockReset();
    }
    commitHook.override = null;
    loadGnucashBookStateMock.mockResolvedValue(linkedBookState());
    updateGnucashBookStateMock.mockImplementation(async (patch) => ({
      ...linkedBookState(),
      ...patch,
    }));
    gnucashProbeBookMock.mockResolvedValue(fixture.probe);
    gnucashListAccountsMock.mockResolvedValue(fixture.accounts);
    gnucashListTransactionsMock.mockResolvedValue({ transactions: [], errors: [] });
    gnucashReadBookMock.mockResolvedValue(makeBook([bookAcct("Savings", "BANK")]));
    backupNowMock.mockResolvedValue({ fileName: "b", path: "/b", createdAt: "x", sizeBytes: 1 });
    loadSettingsMock.mockResolvedValue({
      bookPath: null,
      defaultYear: null,
      backups: { enabled: true, retention: 7, intervalDays: 7, lastBackupAt: null },
    });
  });

  afterEach(() => {
    cleanup();
    t.close();
  });

  const bookPathWrites = () =>
    updateGnucashBookStateMock.mock.calls.filter(
      ([patch]) => (patch as { bookPath?: string }).bookPath !== undefined,
    );

  it("asks with the book-change warning and links a different book only after Use this book", async () => {
    const u = user();
    const onStageChange = vi.fn();
    render(panelElement(t, { paths: [OTHER_PATH], onStageChange }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(BOOK_CHANGE_WARNING)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Full import" })).toBeNull();
    expect(bookPathWrites()).toEqual([]);
    expect(onStageChange.mock.calls.at(-1)).toEqual(["check"]);

    await u.click(within(dialog).getByRole("button", { name: "Use this book" }));
    await waitFor(() => expect(bookPathWrites()).toEqual([[{ bookPath: OTHER_PATH }]]));
    expect(gnucashProbeBookMock).toHaveBeenCalledWith(OTHER_PATH);
    expect(await screen.findByRole("button", { name: "Full import" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("Cancel keeps the linked book and reports the choose stage", async () => {
    const u = user();
    const onStageChange = vi.fn();
    render(panelElement(t, { paths: [OTHER_PATH], onStageChange }));
    const dialog = await screen.findByRole("dialog");
    await u.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(bookPathWrites()).toEqual([]);
    expect(gnucashProbeBookMock).not.toHaveBeenCalledWith(OTHER_PATH);
    expect(onStageChange.mock.calls.at(-1)).toEqual(["choose"]);
    expect(screen.queryByRole("button", { name: "Full import" })).toBeNull();
  });

  it("links the picked book without asking when none is linked, then offers both imports", async () => {
    loadGnucashBookStateMock.mockResolvedValue({
      bookPath: null,
      importAccountGuids: [],
      lastImportAt: null,
    });
    render(panelElement(t, { paths: [OTHER_PATH] }));
    expect(await screen.findByRole("button", { name: "Import a date range" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(bookPathWrites()).toEqual([[{ bookPath: OTHER_PATH }]]);
  });

  it("goes straight to the choice for the book that is already linked", async () => {
    render(panelElement(t));
    expect(await screen.findByRole("button", { name: "Full import" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(bookPathWrites()).toEqual([]);
  });

  it("an XML book blocks the date-range import and points to GnuCash settings", async () => {
    const u = user();
    const onOpenPage = vi.fn();
    gnucashProbeBookMock.mockResolvedValue({ status: "xml" });
    render(panelElement(t, { onOpenPage }));
    await choose(u, "Import a date range");
    expect(screen.getByText(/The linked file is a GnuCash XML book/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Plan import" })).toBeNull();
    await u.click(screen.getByRole("button", { name: "Open GnuCash settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("settings", { settingsTab: "gnucash" });
  });

  it("no saved account mapping blocks the date-range import and points to GnuCash settings", async () => {
    const u = user();
    const onOpenPage = vi.fn();
    await t.repos.accounts.insert({ name: "Unmapped Checking", kind: "checking" });
    render(panelElement(t, { onOpenPage }));
    await choose(u, "Import a date range");
    expect(
      await screen.findByText(
        "Map at least one fin-app account to a GnuCash account before importing a date range.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Plan import" })).toBeNull();
    await u.click(screen.getByRole("button", { name: "Open GnuCash settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("settings", { settingsTab: "gnucash" });
  });

  it("reports check, review and done once each for a date-range import", async () => {
    const u = user();
    const onStageChange = vi.fn();
    const onBusyChange = vi.fn();
    await openDateRange(t, u, { onStageChange, onBusyChange });
    await u.click(await screen.findByRole("button", { name: "Plan import" }));
    await screen.findByText("Nothing to review");
    expect(onStageChange.mock.calls.map(([stage]) => stage)).toEqual(["check", "review"]);
    await u.click(screen.getByRole("button", { name: "Commit import" }));
    await screen.findByText(/^Import complete:/);
    expect(onStageChange.mock.calls.map(([stage]) => stage)).toEqual(["check", "review", "done"]);
    expect(onBusyChange).toHaveBeenCalledWith(true);
    expect(onBusyChange.mock.calls.at(-1)).toEqual([false]);
  });

  it("reports check, review and done once each for a full import", async () => {
    const u = user();
    const onStageChange = vi.fn();
    render(panelElement(t, { onStageChange }));
    await choose(u, "Full import");
    await u.click(screen.getByRole("button", { name: "Load book" }));
    await screen.findByRole("heading", { name: "Preview" });
    expect(onStageChange.mock.calls.map(([stage]) => stage)).toEqual(["check", "review"]);
    await u.click(screen.getByRole("button", { name: "Back up and import" }));
    await u.click(screen.getByRole("button", { name: "Confirm" }));
    await screen.findByText(/^Imported /);
    expect(onStageChange.mock.calls.map(([stage]) => stage)).toEqual(["check", "review", "done"]);
    expect(backupNowMock).toHaveBeenCalledTimes(1);
  });

  it("offers the GnuCash help topic", async () => {
    const u = user();
    render(panelElement(t));
    await u.click(await screen.findByRole("button", { name: "Help: Use a GnuCash book" }));
    expect(await screen.findByRole("dialog", { name: "Help" })).toBeTruthy();
  });
});
