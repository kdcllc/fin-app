// @vitest-environment jsdom
/**
 * Every write that changes transactions announces it exactly once, and a failed write announces
 * nothing. The real Statements, Reconcile and Bills pages run against an in-memory book behind a
 * provider that counts the version it hands out. Module mocks (the import archive) live here.
 * Every name, date and amount is invented.
 */
import React, { useEffect, useState, type ReactNode } from "react";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { formatLocalIsoDate } from "../src/core";
import { AccountChangesContext } from "../src/account-changes";
import { StatementsPage } from "../src/pages/StatementsPage";
import { ReconcilePage } from "../src/pages/ReconcilePage";
import { BillsGridPage } from "../src/pages/BillsGridPage";
import { openTestDb, type TestDb } from "./support/test-db";

vi.mock("../src/import-archive", () => ({
  archiveImportFile: async () => ({
    archivedPath: "/archive/statements/file",
    sha256: "a".repeat(64),
    deduplicated: false,
  }),
}));

type User = ReturnType<typeof userEvent.setup>;

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/statements");
const today = formatLocalIsoDate(new Date());
const year = Number(today.slice(0, 4));

let t: TestDb;
let versionNow = 0;

beforeEach(async () => {
  window.localStorage.clear();
  window.localStorage.setItem("finapp.bills.statusFilter", "[]"); // these tests cover other grid behavior
  window.localStorage.setItem("finapp.bills.showAll", "true");
  versionNow = 0;
  t = openTestDb();
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  await t.repos.ledger.insertAccount({
    name: "Checking Q",
    type: "ASSET",
    subtype: "bank",
    parent_id: root!.id,
  });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  t.close();
});

function Provider({ children }: { children: ReactNode }) {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    versionNow = version;
  }, [version]);
  return (
    <AccountChangesContext.Provider value={{ version, notify: () => setVersion((n) => n + 1) }}>
      {children}
    </AccountChangesContext.Provider>
  );
}

const countTransactions = async () =>
  (await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM transactions"))[0].n;

describe("Statements", () => {
  async function pickOfx(user: User) {
    const page = render(
      <Provider>
        <StatementsPage
          repos={t.repos}
          onBusyChange={() => {}}
          pickStatementPath={async () => join(FIXTURES, "ofx/checking-v1.ofx")}
          readFile={async (path: string) => new Uint8Array(readFileSync(path))}
        />
      </Provider>,
    );
    await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
    await user.selectOptions(await screen.findByLabelText("Import into"), "Checking Q");
    const commit = await screen.findByRole("button", { name: "Import 5 transactions" });
    return { page, commit };
  }

  // Fails if a Statements commit does not announce, or announces more than once.
  it("announces once on commit and once on undo", async () => {
    const user = userEvent.setup();
    const { commit } = await pickOfx(user);
    expect(versionNow).toBe(0);
    await user.click(commit);
    await screen.findByText("Imported 5, linked 0, skipped 0, not read 2.");
    expect(await countTransactions()).toBe(5);
    expect(versionNow).toBe(1);

    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await user.click(screen.getByRole("button", { name: "Undo import" }));
    await screen.findByText("Import undone.");
    expect(await countTransactions()).toBe(0);
    expect(versionNow).toBe(2);
  });

  // Fails if a refused commit still announces.
  it("does not announce when the commit fails", async () => {
    vi.spyOn(t.repos.statements, "commitImport").mockRejectedValue(new Error("commit boom"));
    const user = userEvent.setup();
    const { commit } = await pickOfx(user);
    await user.click(commit);
    expect((await screen.findByRole("alert")).textContent).toBe("commit boom");
    expect(await countTransactions()).toBe(0);
    expect(versionNow).toBe(0);
  });

  // Fails if a refused undo still announces.
  it("does not announce when the undo fails", async () => {
    const user = userEvent.setup();
    const { commit } = await pickOfx(user);
    await user.click(commit);
    await screen.findByText("Imported 5, linked 0, skipped 0, not read 2.");
    expect(versionNow).toBe(1);
    vi.spyOn(t.repos.statements, "undoImport").mockRejectedValue(new Error("undo boom"));
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await user.click(screen.getByRole("button", { name: "Undo import" }));
    expect((await screen.findByRole("alert")).textContent).toBe("undo boom");
    expect(await countTransactions()).toBe(5);
    expect(versionNow).toBe(1);
  });
});

describe("Reconcile", () => {
  async function seedPayment() {
    const bank = await t.repos.accounts.insert({ name: "Announce Checking", kind: "checking" });
    const payee = await t.repos.payees.insert({ name: "Announce Co" });
    await t.repos.payments.insert({
      payee_id: payee.id,
      account_id: bank.id,
      category_id: null,
      date: today,
      amount_cents: 4321,
      memo: "tick me",
      source: "manual",
    });
    return (await t.repos.ledger.listAccounts()).find((a) => a.name === "Announce Checking")!;
  }

  async function startSession(user: User, accountId: number) {
    render(
      <Provider>
        <ReconcilePage repos={t.repos} accountId={accountId} onClose={() => {}} />
      </Provider>,
    );
    const balance = await screen.findByLabelText("Ending balance");
    await user.clear(balance);
    await user.type(balance, "43.21");
    await user.click(screen.getByRole("button", { name: "Start" }));
    await screen.findByText("tick me");
  }

  const clearedRows = async () =>
    (
      await t.db.select<{ n: number }>(
        "SELECT COUNT(*) AS n FROM splits WHERE reconcile_state = 'c'",
      )
    )[0].n;

  // Fails if a failed tick announces.
  it("does not announce when the tick fails, and announces once when it works", async () => {
    const account = await seedPayment();
    const user = userEvent.setup();
    const spy = vi
      .spyOn(t.repos.ledger, "setSplitStates")
      .mockRejectedValueOnce(new Error("tick boom"));
    await startSession(user, account.id);
    await user.click(screen.getByRole("checkbox", { name: /^Clear / }));
    expect((await screen.findByRole("alert")).textContent).toContain("tick boom");
    expect(await clearedRows()).toBe(0);
    expect(versionNow).toBe(0);

    spy.mockRestore();
    await user.click(screen.getByRole("checkbox", { name: /^Clear / }));
    await waitFor(() => expect(versionNow).toBe(1));
    expect(await clearedRows()).toBe(1);
  });
});

describe("Bills", () => {
  let monthName: string;
  beforeEach(async () => {
    monthName = "January";
    const bank = await t.repos.accounts.insert({ name: "Bills Checking", kind: "checking" });
    const cat = await t.repos.categories.insert({ name: "Bills Utilities" });
    const payee = await t.repos.payees.insert({
      name: "Bills Power Co",
      default_account_id: bank.id,
      default_category_id: cat.id,
    });
    await t.repos.payments.insert({
      payee_id: payee.id,
      account_id: bank.id,
      category_id: cat.id,
      date: `${year}-01-10`,
      amount_cents: 1000,
      memo: "first",
      source: "manual",
    });
  });

  async function openCell(user: User) {
    render(
      <Provider>
        <BillsGridPage repos={t.repos} initialYear={year} />
      </Provider>,
    );
    await user.click(
      await screen.findByRole("button", { name: `Open Bills Power Co ${monthName} ${year}` }),
    );
    await screen.findByRole("heading", { level: 2, name: `Bills Power Co - ${monthName} ${year}` });
  }

  async function addPayment(user: User) {
    await user.type(screen.getByLabelText("Amount"), "5.00");
    await user.click(screen.getByRole("button", { name: "Add payment" }));
  }

  async function editFirst(user: User) {
    const row = screen
      .getAllByRole("listitem")
      .find((item) => item.textContent?.startsWith("01/10 $10.00"))!;
    await user.click(within(row).getByRole("button", { name: "Edit" }));
    const amount = within(row).getByLabelText("Amount");
    await user.clear(amount);
    await user.type(amount, "12.00");
    await user.click(within(row).getByRole("button", { name: "Save" }));
  }

  const storedAmounts = async () =>
    (
      await t.db.select<{ amount_cents: number }>(
        "SELECT -s.amount_cents AS amount_cents FROM splits s JOIN accounts a ON a.id = s.account_id WHERE a.name = 'Bills Checking' ORDER BY 1",
      )
    ).map((r) => r.amount_cents);

  // Fails if creating a payment on the grid does not announce, or announces twice.
  it("announces once on create and once on update", async () => {
    const user = userEvent.setup();
    await openCell(user);
    await addPayment(user);
    await screen.findByText("Payment saved.");
    expect(await storedAmounts()).toEqual([500, 1000]);
    expect(versionNow).toBe(1);

    await editFirst(user);
    await screen.findByText("Payment updated.");
    expect(await storedAmounts()).toEqual([500, 1200]);
    expect(versionNow).toBe(2);
  });

  // Fails if a refused create still announces.
  it("does not announce when the create fails", async () => {
    vi.spyOn(t.repos.payments, "insert").mockRejectedValue(new Error("create boom"));
    const user = userEvent.setup();
    await openCell(user);
    await addPayment(user);
    expect((await screen.findByRole("alert")).textContent).toContain("create boom");
    expect(await storedAmounts()).toEqual([1000]);
    expect(versionNow).toBe(0);
  });

  // Fails if a refused update still announces.
  it("does not announce when the update fails", async () => {
    vi.spyOn(t.repos.payments, "update").mockRejectedValue(new Error("update boom"));
    const user = userEvent.setup();
    await openCell(user);
    await editFirst(user);
    expect((await screen.findByRole("alert")).textContent).toContain("update boom");
    expect(await storedAmounts()).toEqual([1000]);
    expect(versionNow).toBe(0);
  });
});
