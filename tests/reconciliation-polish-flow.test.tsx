// @vitest-environment jsdom
/**
 * Cross-task flows for reconciliation polish over a real temp book (better-sqlite3 with the
 * production migrations): Register -> Reconcile button, mixed split states across a transfer,
 * zero-qualifying refusal and form reset, and backend write failures on the Reconcile page.
 */
import React, { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  postTransaction,
  type LedgerAccount,
  type Repositories,
  type Transaction,
} from "../src/core";
import { AccountsPage } from "../src/pages/AccountsPage";
import { ReconcilePage } from "../src/pages/ReconcilePage";
import { RegisterPage } from "../src/pages/RegisterPage";
import { openTestDb, type TestDb } from "./support/test-db";

type HostPage = "accounts" | "register" | "reconcile";

// F17: findBy*/waitFor default to 1 s and a test to 5 s; under a parallel full run the shell and
// the multi-step flows render slower than that. userEvent below uses `delay: null` (no timers).
configure({ asyncUtilTimeout: 4000 });
vi.setConfig({ testTimeout: 30_000 });

let t: TestDb;
let checking: LedgerAccount;
let savings: LedgerAccount;
let groceries: LedgerAccount;
let opening: Transaction;
let transfer: Transaction;

async function sys(role: "root_asset" | "root_expense" | "opening_balances") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

async function ownStates(tx: Transaction, accountId: number): Promise<string[]> {
  const rows = await t.db.select<{ s: string }>(
    "SELECT reconcile_state AS s FROM splits WHERE transaction_id = ? AND account_id = ? ORDER BY id",
    [tx.id, accountId],
  );
  return rows.map((r) => r.s);
}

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

beforeEach(async () => {
  t = openTestDb();
  const ledger = t.repos.ledger;
  const assetRoot = (await sys("root_asset")).id;
  checking = await ledger.insertAccount({
    name: "Checking P",
    type: "ASSET",
    subtype: "bank",
    parent_id: assetRoot,
  });
  savings = await ledger.insertAccount({
    name: "Savings P",
    type: "ASSET",
    subtype: "bank",
    parent_id: assetRoot,
  });
  groceries = await ledger.insertAccount({
    name: "Groceries P",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  opening = await postTransaction(ledger, {
    date: "2020-01-02",
    memo: "Opening",
    splits: [
      { account_id: checking.id, amount_cents: 100000 },
      { account_id: (await sys("opening_balances")).id, amount_cents: -100000 },
    ],
  });
  // Transfer: two Checking splits (-3000, -2000) into Savings (+5000).
  transfer = await postTransaction(ledger, {
    date: "2020-03-01",
    memo: "Move",
    splits: [
      { account_id: checking.id, amount_cents: -3000 },
      { account_id: checking.id, amount_cents: -2000 },
      { account_id: savings.id, amount_cents: 5000 },
    ],
  });
  await postTransaction(ledger, {
    date: "2020-01-05",
    memo: "Snack",
    splits: [
      { account_id: groceries.id, amount_cents: 500 },
      { account_id: savings.id, amount_cents: -500 },
    ],
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

function Host({ start, startId }: { start: HostPage; startId?: number }) {
  const [page, setPage] = useState<HostPage>(start);
  const [accountId, setAccountId] = useState<number | undefined>(startId);
  const openRegister = (id: number) => {
    setAccountId(id);
    setPage("register");
  };
  const openReconcile = (id: number) => {
    setAccountId(id);
    setPage("reconcile");
  };
  // The register opens on the current month; these tests use older dates.
  useEffect(() => {
    if (page === "register") showAllDatesSoon();
  }, [page, accountId]);
  return (
    <div>
      <button type="button" onClick={() => setPage("accounts")}>
        Go to Accounts
      </button>
      {page === "accounts" && (
        <AccountsPage repos={t.repos} onOpenRegister={openRegister} onReconcile={openReconcile} />
      )}
      {page === "register" && (
        <RegisterPage repos={t.repos} initialAccountId={accountId} onReconcile={openReconcile} />
      )}
      {page === "reconcile" && accountId !== undefined && (
        <ReconcilePage repos={t.repos} accountId={accountId} onClose={openRegister} />
      )}
    </div>
  );
}

type User = ReturnType<typeof userEvent.setup>;

async function startSession(user: User, date: string, balance: string, label = "Start") {
  fireEvent.change(await screen.findByLabelText("Statement date"), { target: { value: date } });
  const input = screen.getByLabelText("Ending balance");
  await user.clear(input);
  await user.type(input, balance);
  await user.click(screen.getByRole("button", { name: label }));
}

const difference = () => screen.getByTestId("reconcile-difference").textContent;
const finishButton = () => screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement;
const rButton = (tx: Transaction) => {
  const row = document.querySelector(`tr[data-transaction-id="${tx.id}"]`);
  if (row === null) throw new Error(`no register row for transaction ${tx.id}`);
  return within(row as HTMLElement).getByRole("button", { name: /^Reconcile state / });
};
const historyCells = () =>
  within(document.querySelector(".reconcile-history") as HTMLElement)
    .getAllByRole("row")
    .slice(1)
    .map((r) =>
      within(r)
        .queryAllByRole("cell")
        .map((c) => c.textContent),
    );

async function openReconcileFromAccounts(user: User, name: string) {
  const label = await screen.findByRole("button", { name });
  await user.click(label.closest("tr") as HTMLElement);
  await user.click(screen.getByRole("button", { name: "Reconcile" }));
  await screen.findByRole("heading", { level: 1, name: "Reconcile" });
}

/** Mixed Checking states, then reconcile Checking through the UI (both rows ticked). */
async function reconcileChecking(user: User) {
  await t.db.execute(
    "UPDATE splits SET reconcile_state = 'c' WHERE id = (SELECT MIN(id) FROM splits WHERE transaction_id = ? AND account_id = ?)",
    [transfer.id, checking.id],
  );
  render(<Host start="accounts" />);
  await openReconcileFromAccounts(user, "Checking P");
  await startSession(user, "2020-03-15", "950.00");
  await user.click(await screen.findByLabelText(/Clear 2020-01-02/));
  await user.click(await screen.findByLabelText(/Clear 2020-03-01/));
  await waitFor(() => expect(difference()).toBe("$0.00"));
  await waitFor(() => expect(finishButton().disabled).toBe(false));
  await user.click(finishButton());
  await screen.findByText("Reconciled 2 transactions");
}

describe("Register -> Reconcile button (B19)", () => {
  it("opens the Reconcile page for the register's ASSET account", async () => {
    const user = userEvent.setup({ delay: null });
    render(<Host start="register" startId={checking.id} />);
    await screen.findByRole("heading", { level: 1, name: "Checking P" });
    await user.click(await screen.findByRole("button", { name: "Reconcile" }));
    await screen.findByRole("heading", { level: 1, name: "Reconcile" });
    const header = (await screen.findByRole("heading", { level: 1, name: "Reconcile" })).closest(
      "header",
    ) as HTMLElement;
    expect(await within(header).findByText("Checking P")).toBeTruthy();
  });

  it("disables the Reconcile button for an EXPENSE account", async () => {
    render(<Host start="register" startId={groceries.id} />);
    await screen.findByRole("heading", { level: 1, name: "Groceries P" });
    await waitFor(() => expect(document.querySelector("tr[data-transaction-id]")).not.toBeNull());
    expect((screen.getByRole("button", { name: "Reconcile" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});

describe("mixed n/c transfer across two accounts", () => {
  it("ticks all open own splits, finishes with 2 transactions, and un-reconcile confirms are account-scoped", async () => {
    const user = userEvent.setup({ delay: null });
    // Checking-side open own splits of the transfer: n + c.
    await t.db.execute(
      "UPDATE splits SET reconcile_state = 'c' WHERE id = (SELECT MIN(id) FROM splits WHERE transaction_id = ? AND account_id = ?)",
      [transfer.id, checking.id],
    );
    expect(await ownStates(transfer, checking.id)).toEqual(["c", "n"]);

    render(<Host start="accounts" />);
    await openReconcileFromAccounts(user, "Checking P");
    await startSession(user, "2020-03-15", "950.00");

    // (a) the mixed row shows unticked and the cleared balance excludes it.
    const box = (await screen.findByLabelText(/Clear 2020-03-01/)) as HTMLInputElement;
    expect(box.checked).toBe(false);
    await waitFor(() => expect(difference()).toBe("$950.00"));
    expect(screen.getByTestId("reconcile-cleared").textContent).toBe("$0.00");
    await user.click(screen.getByLabelText(/Clear 2020-01-02/));
    await waitFor(() => expect(difference()).toBe("-$50.00"));
    expect(finishButton().disabled).toBe(true);

    // (b) ticking makes all open own splits c.
    await user.click(screen.getByLabelText(/Clear 2020-03-01/));
    await waitFor(() => expect(difference()).toBe("$0.00"));
    expect(await ownStates(transfer, checking.id)).toEqual(["c", "c"]);
    expect(await ownStates(transfer, savings.id)).toEqual(["n"]);

    // (c) Finish shows 2 transactions in the status line and in history.
    await waitFor(() => expect(finishButton().disabled).toBe(false));
    await user.click(finishButton());
    await screen.findByText("Reconciled 2 transactions");
    expect(await ownStates(transfer, checking.id)).toEqual(["y", "y"]);
    expect(historyCells()).toEqual([["2020-03-15", "$950.00", "2 transactions"]]);

    // Reconcile Savings too: 5000 - 500 = 4500.
    await user.click(screen.getByRole("button", { name: "Go to Accounts" }));
    await openReconcileFromAccounts(user, "Savings P");
    await startSession(user, "2020-03-15", "45.00");
    await user.click(await screen.findByLabelText(/Clear 2020-01-05/));
    await user.click(await screen.findByLabelText(/Clear 2020-03-01/));
    await waitFor(() => expect(difference()).toBe("$0.00"));
    await waitFor(() => expect(finishButton().disabled).toBe(false));
    await user.click(finishButton());
    await screen.findByText("Reconciled 2 transactions");

    // (d) Checking register: the other account still holds y, so the transfer stays locked.
    await user.click(screen.getByRole("button", { name: "Go to Accounts" }));
    await user.click(await screen.findByRole("button", { name: "Checking P" }));
    await screen.findByRole("heading", { level: 1, name: "Checking P" });
    await waitFor(() => expect(rButton(transfer).textContent).toBe("y"));
    await user.click(rButton(transfer));
    const lockedGroup = await screen.findByRole("dialog");
    expect(lockedGroup.textContent).toMatch(
      /stays locked until its reconciled splits in other accounts/,
    );
    expect(lockedGroup.textContent).not.toMatch(/becomes editable again/);
    await user.click(screen.getByRole("button", { name: "Confirm un-reconcile" }));
    await waitFor(() => expect(rButton(transfer).textContent).toBe("c"));
    expect(await ownStates(transfer, checking.id)).toEqual(["c", "c"]);
    expect(await ownStates(transfer, savings.id)).toEqual(["y"]);

    // Savings register, Checking now un-reconciled: editable again.
    await user.click(screen.getByRole("button", { name: "Go to Accounts" }));
    await user.click(await screen.findByRole("button", { name: "Savings P" }));
    await screen.findByRole("heading", { level: 1, name: "Savings P" });
    await waitFor(() => expect(rButton(transfer).textContent).toBe("y"));
    await user.click(rButton(transfer));
    const freeGroup = await screen.findByRole("dialog");
    expect(freeGroup.textContent).toMatch(/It becomes editable again\./);
    expect(freeGroup.textContent).not.toMatch(/stays locked/);
  });
});

describe("finish resets the form and refuses an empty finish (B24)", () => {
  it("clears the balance input and records no 0-transaction history row", async () => {
    const user = userEvent.setup({ delay: null });
    await reconcileChecking(user);
    expect((screen.getByLabelText("Ending balance") as HTMLInputElement).value).toBe("");
    expect(historyCells()).toEqual([["2020-03-15", "$950.00", "2 transactions"]]);

    // Second session: nothing is open, so Finish is refused.
    await startSession(user, "2020-03-20", "950.00");
    await waitFor(() => expect(difference()).toBe("$0.00"));
    await waitFor(() => expect(finishButton().disabled).toBe(false));
    await user.click(finishButton());
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Nothing to reconcile: no cleared transactions on or before 2020-03-20.",
    );
    expect(screen.queryByText(/^Reconciled \d+ transaction/)).toBeNull();
    expect(historyCells()).toEqual([["2020-03-15", "$950.00", "2 transactions"]]);
    expect(screen.queryByText("0 transactions")).toBeNull();
    const count = await t.db.select<{ n: number }>(
      "SELECT COUNT(*) AS n FROM reconciliations WHERE account_id = ? AND finished_at IS NOT NULL",
      [checking.id],
    );
    expect(count[0].n).toBe(1);
  });
});

describe("backend write failures on the Reconcile page (B15)", () => {
  function readOnlyRepos(): Repositories {
    const fail = async () => {
      throw new Error("The book is read-only.");
    };
    return {
      ...t.repos,
      ledger: {
        ...t.repos.ledger,
        insertInProgressReconciliation: fail,
        updateInProgressReconciliation: fail,
        setSplitStates: fail,
        inTransaction: fail,
      },
    };
  }

  it("shows the error when Start is refused", async () => {
    const user = userEvent.setup({ delay: null });
    render(<ReconcilePage repos={readOnlyRepos()} accountId={checking.id} onClose={() => {}} />);
    await startSession(user, "2020-03-15", "950.00");
    expect((await screen.findByRole("alert")).textContent).toBe("The book is read-only.");
    expect(screen.queryByRole("status")).toBeNull();
    expect(await t.repos.ledger.getInProgressReconciliation(checking.id)).toBeNull();
  });

  it("shows the error when ticking a transaction is refused", async () => {
    const user = userEvent.setup({ delay: null });
    await t.repos.ledger.insertInProgressReconciliation(
      checking.id,
      "2020-03-15",
      95000,
      new Date().toISOString(),
    );
    render(<ReconcilePage repos={readOnlyRepos()} accountId={checking.id} onClose={() => {}} />);
    await user.click(await screen.findByLabelText(/Clear 2020-01-02/));
    expect((await screen.findByRole("alert")).textContent).toBe("The book is read-only.");
    expect(screen.queryByText(/^Reconciled/)).toBeNull();
    expect((screen.getByLabelText(/Clear 2020-01-02/) as HTMLInputElement).checked).toBe(false);
    expect(await ownStates(opening, checking.id)).toEqual(["n"]);
  });
});
