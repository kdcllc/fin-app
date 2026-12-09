// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { postTransaction, startOrResume, type LedgerAccount, type Repositories } from "../src/core";
import { ReconcilePage } from "../src/pages/ReconcilePage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let checking: LedgerAccount;
let groceries: LedgerAccount;

beforeEach(async () => {
  t = openTestDb();
  const ledger = t.repos.ledger;
  const assetRoot = await ledger.getSystemAccount("root_asset");
  const expRoot = await ledger.getSystemAccount("root_expense");
  if (assetRoot === null || expRoot === null) throw new Error("missing roots");
  checking = await ledger.insertAccount({
    name: "Checking E",
    type: "ASSET",
    subtype: "bank",
    parent_id: assetRoot.id,
  });
  groceries = await ledger.insertAccount({
    name: "Groceries E",
    type: "EXPENSE",
    parent_id: expRoot.id,
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

async function importBalance(cents: number, date: string, file = "jan.ofx") {
  await t.repos.statements.commitImport({
    account_id: checking.id,
    format: "ofx",
    source_file: file,
    content_hash: `hash-${file}`,
    period_start: null,
    period_end: null,
    ledger_balance: { amount_cents: cents, date },
    statement_key: null,
    csv_profile: null,
    payees_to_create: [],
    created: [],
    linked: [],
    ignored: [],
    skipped_count: 0,
    unparsed_count: 0,
  });
}

function renderPage(repos: Repositories = t.repos) {
  return render(<ReconcilePage repos={repos} accountId={checking.id} onClose={vi.fn()} />);
}

const NOTE = "Prefilled from statement jan.ofx (balance as of 2021-01-31).";

describe("statement prefill", () => {
  it("prefills fields and note, and hides the note after an edit", async () => {
    await importBalance(123456, "2021-01-31");
    renderPage();
    expect(await screen.findByText(NOTE)).toBeTruthy();
    expect((screen.getByLabelText("Statement date") as HTMLInputElement).value).toBe("2021-01-31");
    expect((screen.getByLabelText("Ending balance") as HTMLInputElement).value).toBe("1234.56");
    await userEvent.setup().type(screen.getByLabelText("Ending balance"), "0");
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it("hides the note after editing the date", async () => {
    await importBalance(100, "2021-01-31");
    renderPage();
    await screen.findByText(NOTE);
    fireEvent.change(screen.getByLabelText("Statement date"), { target: { value: "2021-02-01" } });
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it("hides the note once the session starts", async () => {
    await importBalance(0, "2021-01-31");
    renderPage();
    await screen.findByText(NOTE);
    await userEvent.setup().click(screen.getByRole("button", { name: "Start" }));
    await screen.findByRole("button", { name: "Update" });
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it("session values win over the prefill", async () => {
    await importBalance(123456, "2021-01-31");
    await startOrResume(t.repos.ledger, checking.id, "2021-02-15", 5000);
    renderPage();
    await screen.findByRole("button", { name: "Update" });
    expect((screen.getByLabelText("Statement date") as HTMLInputElement).value).toBe("2021-02-15");
    expect((screen.getByLabelText("Ending balance") as HTMLInputElement).value).toBe("50.00");
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it("surfaces a failing prefill in the alert and keeps default fields", async () => {
    const failing = {
      ...t.repos,
      statements: {
        ...t.repos.statements,
        latestStatementBalance: () => Promise.reject(new Error("prefill boom")),
      },
    } as Repositories;
    renderPage(failing);
    expect((await screen.findByRole("alert")).textContent).toBe("prefill boom");
    expect((screen.getByLabelText("Ending balance") as HTMLInputElement).value).toBe("");
    expect(screen.queryByText(/Prefilled from statement/)).toBeNull();
  });
});

describe("Record empty statement", () => {
  const record = () => screen.queryByRole("button", { name: "Record empty statement" });

  it("is hidden without a session", async () => {
    renderPage();
    await screen.findByRole("button", { name: "Start" });
    expect(record()).toBeNull();
  });

  it("is hidden when the difference is non-zero", async () => {
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 100);
    renderPage();
    await waitFor(() =>
      expect(screen.getByTestId("reconcile-difference").textContent).toBe("$1.00"),
    );
    expect(record()).toBeNull();
  });

  it("is hidden when the form is dirty", async () => {
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 0);
    renderPage();
    await waitFor(() => expect(record()).not.toBeNull());
    fireEvent.change(screen.getByLabelText("Statement date"), { target: { value: "2021-02-02" } });
    expect(record()).toBeNull();
  });

  it("is hidden when a cleared transaction qualifies", async () => {
    const txn = await postTransaction(t.repos.ledger, {
      date: "2021-01-10",
      splits: [
        { account_id: checking.id, amount_cents: 700 },
        { account_id: groceries.id, amount_cents: -700 },
      ],
    });
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 700);
    await t.repos.ledger.setSplitStates(checking.id, txn.id, ["n", "c"], "c");
    renderPage();
    await waitFor(() =>
      expect(screen.getByTestId("reconcile-difference").textContent).toBe("$0.00"),
    );
    await screen.findByLabelText(/Clear 2021-01-10/);
    expect(record()).toBeNull();
  });

  async function postInto(date: string, cents: number, state: "n" | "c") {
    const txn = await postTransaction(t.repos.ledger, {
      date,
      splits: [
        { account_id: checking.id, amount_cents: cents },
        { account_id: groceries.id, amount_cents: -cents },
      ],
    });
    if (state === "c") await t.repos.ledger.setSplitStates(checking.id, txn.id, ["n", "c"], "c");
    return txn;
  }

  it("is shown when the only candidate is uncleared", async () => {
    await postInto("2021-01-10", 700, "n");
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 0);
    renderPage();
    await screen.findByLabelText(/Clear 2021-01-10/);
    await waitFor(() =>
      expect(screen.getByTestId("reconcile-difference").textContent).toBe("$0.00"),
    );
    expect(record()).not.toBeNull();
  });

  it("is still shown when the only cleared candidate is dated after the statement date", async () => {
    await postInto("2021-02-10", 700, "c");
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 0);
    renderPage();
    await screen.findByRole("button", { name: "Update" });
    await userEvent
      .setup()
      .click(screen.getByLabelText("Show transactions after the statement date"));
    const later = await screen.findByLabelText(/Clear 2021-02-10/);
    expect((later as HTMLInputElement).checked).toBe(true);
    await waitFor(() =>
      expect(screen.getByTestId("reconcile-difference").textContent).toBe("$0.00"),
    );
    expect(record()).not.toBeNull();
  });

  it("is hidden when a cleared candidate is dated exactly on the statement date", async () => {
    await postInto("2021-01-31", 700, "c");
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 700);
    renderPage();
    const box = await screen.findByLabelText(/Clear 2021-01-31/);
    expect((box as HTMLInputElement).checked).toBe(true);
    await waitFor(() =>
      expect(screen.getByTestId("reconcile-difference").textContent).toBe("$0.00"),
    );
    expect(record()).toBeNull();
  });

  it("does not claim an empty statement when the finish actually reconciled a transaction", async () => {
    const user = userEvent.setup();
    await postInto("2021-01-10", 700, "c");
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 700);
    // The candidates load comes back empty, so the button is shown although one transaction qualifies.
    const staleLedger = {
      ...t.repos.ledger,
      listReconcileCandidates: () => Promise.resolve([]),
    };
    renderPage({ ...t.repos, ledger: staleLedger } as Repositories);
    await waitFor(() =>
      expect(screen.getByTestId("reconcile-difference").textContent).toBe("$0.00"),
    );
    await waitFor(() => expect(record()).not.toBeNull());
    await user.click(record()!);
    await user.click(screen.getByRole("button", { name: "Record" }));
    expect(await screen.findByText("Reconciled 1 transaction")).toBeTruthy();
    expect(screen.queryByText(/Recorded an empty statement/)).toBeNull();
  });

  it("cancel hides the confirm; record finishes with a 0 transactions history row", async () => {
    const user = userEvent.setup();
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 0);
    renderPage();
    await waitFor(() => expect(record()).not.toBeNull());
    await user.click(record()!);
    const prompt = "Record a reconciliation with no transactions for 2021-01-31?";
    expect(screen.getByText(prompt)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(prompt)).toBeNull();
    expect(record()).not.toBeNull();
    await user.click(record()!);
    await user.click(screen.getByRole("button", { name: "Record" }));
    expect(await screen.findByText("Recorded an empty statement for 2021-01-31.")).toBeTruthy();
    expect(await screen.findByText("0 transactions")).toBeTruthy();
    expect(await t.repos.ledger.getInProgressReconciliation(checking.id)).toBeNull();
    expect(screen.getByRole("button", { name: "Start" })).toBeTruthy();
  });
});

describe("page states and validation", () => {
  it("shows a loading status before the page loads", async () => {
    const pending: Array<(value: LedgerAccount | null) => void> = [];
    const slowLedger = {
      ...t.repos.ledger,
      getAccount: (id: number) =>
        pending.length === 0
          ? new Promise<LedgerAccount | null>((resolve) => pending.push(resolve))
          : t.repos.ledger.getAccount(id),
    };
    renderPage({ ...t.repos, ledger: slowLedger } as Repositories);
    expect((await screen.findByRole("status")).textContent).toBe("Loading reconciliation…");
    expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
    expect(pending.length).toBeGreaterThan(0);
    for (const resolve of pending) resolve(checking);
    await screen.findByRole("button", { name: "Start" });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows the account name under the page heading", async () => {
    renderPage();
    const heading = await screen.findByRole("heading", { level: 1, name: "Reconcile" });
    expect(
      await within(heading.closest("header") as HTMLElement).findByText("Checking E"),
    ).toBeTruthy();
  });

  it("refuses Start without a parsable ending balance and shows the message", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Start" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Enter the statement ending balance, for example 1234.56.",
    );
    expect(await t.repos.ledger.getInProgressReconciliation(checking.id)).toBeNull();
  });

  it("refuses Start without a statement date and shows the message", async () => {
    const user = userEvent.setup();
    renderPage();
    fireEvent.change(await screen.findByLabelText("Statement date"), { target: { value: "" } });
    await user.type(screen.getByLabelText("Ending balance"), "10.00");
    await user.click(screen.getByRole("button", { name: "Start" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Enter the statement date.");
    expect(await t.repos.ledger.getInProgressReconciliation(checking.id)).toBeNull();
  });

  it("shows empty candidates and empty history states with a session open", async () => {
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 0);
    renderPage();
    expect(await screen.findByText("No transactions to reconcile.")).toBeTruthy();
    expect(screen.getByText("No finished reconciliations yet.")).toBeTruthy();
  });

  it("labels a zero difference as balanced and a non-zero one as out of balance", async () => {
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 100);
    renderPage();
    expect(await screen.findByText("Out of balance")).toBeTruthy();
    expect(screen.queryByText("Balanced")).toBeNull();
    const user = userEvent.setup();
    const input = screen.getByLabelText("Ending balance");
    await user.clear(input);
    await user.type(input, "0.00");
    expect(await screen.findByText("Balanced")).toBeTruthy();
    expect(screen.queryByText("Out of balance")).toBeNull();
  });

  it("disables Finish while the form is dirty even at a zero difference", async () => {
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 0);
    renderPage();
    await screen.findByText("Balanced");
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    fireEvent.change(screen.getByLabelText("Statement date"), { target: { value: "2021-02-02" } });
    expect((screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("surfaces an initial load failure in the alert without empty states", async () => {
    const failing = {
      ...t.repos,
      ledger: { ...t.repos.ledger, getAccount: () => Promise.reject(new Error("load boom")) },
    } as Repositories;
    renderPage(failing);
    expect((await screen.findByRole("alert")).textContent).toBe("load boom");
    expect(screen.queryByText("No finished reconciliations yet.")).toBeNull();
    expect(screen.queryByText("No transactions to reconcile.")).toBeNull();
  });

  it("explains a non-reconcilable account instead of listing candidates", async () => {
    render(<ReconcilePage repos={t.repos} accountId={groceries.id} onClose={vi.fn()} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/cannot be reconciled/);
    expect(screen.queryByRole("table", { name: "Transactions to reconcile" })).toBeNull();
  });
});

describe("page parts and fallbacks", () => {
  const candidatesTable = () => screen.getByRole("table", { name: "Transactions to reconcile" });

  it("offers Save and close only while a session exists", async () => {
    renderPage();
    await screen.findByRole("button", { name: "Start" });
    expect(screen.queryByRole("button", { name: "Save and close" })).toBeNull();
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
    cleanup();
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 0);
    renderPage();
    expect(await screen.findByRole("button", { name: "Save and close" })).toBeTruthy();
  });

  it("disables Start while a slow Start is in flight", async () => {
    const user = userEvent.setup();
    const gates: Array<() => void> = [];
    const slowLedger = {
      ...t.repos.ledger,
      insertInProgressReconciliation: (
        ...args: Parameters<typeof t.repos.ledger.insertInProgressReconciliation>
      ) =>
        new Promise<void>((resolve) => gates.push(resolve)).then(() =>
          t.repos.ledger.insertInProgressReconciliation(...args),
        ),
    };
    renderPage({ ...t.repos, ledger: slowLedger } as Repositories);
    fireEvent.change(await screen.findByLabelText("Statement date"), {
      target: { value: "2021-01-31" },
    });
    await user.type(screen.getByLabelText("Ending balance"), "0.00");
    const start = screen.getByRole("button", { name: "Start" }) as HTMLButtonElement;
    expect(start.disabled).toBe(false);
    await user.click(start);
    await waitFor(() => expect(start.disabled).toBe(true));
    for (const release of gates) release();
    await screen.findByRole("button", { name: "Update" });
    expect((screen.getByRole("button", { name: "Update" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  function gatedLedger(gates: Array<() => void>) {
    return {
      ...t.repos.ledger,
      inTransaction: (...args: Parameters<typeof t.repos.ledger.inTransaction>) =>
        new Promise<void>((resolve) => gates.push(resolve)).then(() =>
          t.repos.ledger.inTransaction(...args),
        ),
    } as typeof t.repos.ledger;
  }

  it("disables Finish while a slow Finish is in flight", async () => {
    const user = userEvent.setup();
    const gates: Array<() => void> = [];
    const txn = await postTransaction(t.repos.ledger, {
      date: "2021-01-10",
      splits: [
        { account_id: checking.id, amount_cents: 700 },
        { account_id: groceries.id, amount_cents: -700 },
      ],
    });
    await t.repos.ledger.setSplitStates(checking.id, txn.id, ["n", "c"], "c");
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 700);
    renderPage({ ...t.repos, ledger: gatedLedger(gates) } as Repositories);
    const finish = (await screen.findByRole("button", { name: "Finish" })) as HTMLButtonElement;
    await waitFor(() => expect(finish.disabled).toBe(false));
    await user.click(finish);
    await waitFor(() => expect(finish.disabled).toBe(true));
    for (const release of gates) release();
    expect(await screen.findByText("Reconciled 1 transaction")).toBeTruthy();
  });

  it("hides Record empty statement while a slow Finish is in flight", async () => {
    const user = userEvent.setup();
    const gates: Array<() => void> = [];
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 0);
    renderPage({ ...t.repos, ledger: gatedLedger(gates) } as Repositories);
    await screen.findByRole("button", { name: "Record empty statement" });
    const finish = screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement;
    await user.click(finish);
    await waitFor(() => expect(finish.disabled).toBe(true));
    expect(screen.queryByRole("button", { name: "Record empty statement" })).toBeNull();
    for (const release of gates) release();
    await waitFor(() => expect(finish.disabled).toBe(false));
  });

  async function postWithPayeeAndMemo() {
    const store = await t.repos.payees.insert({ name: "Memo Mart" });
    await postTransaction(t.repos.ledger, {
      date: "2021-01-10",
      payee_id: store.id,
      memo: "Weekly shop memo",
      splits: [
        { account_id: checking.id, amount_cents: -700 },
        { account_id: groceries.id, amount_cents: 700 },
      ],
    });
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 0);
  }

  it("shows the memo text in the candidates table", async () => {
    await postWithPayeeAndMemo();
    renderPage();
    await screen.findByLabelText(/Clear 2021-01-10/);
    expect(within(candidatesTable()).getByText("Weekly shop memo")).toBeTruthy();
  });

  it("shows the payee name in the candidates table", async () => {
    await postWithPayeeAndMemo();
    renderPage();
    await screen.findByLabelText(/Clear 2021-01-10/);
    expect(within(candidatesTable()).getByText("Memo Mart")).toBeTruthy();
  });

  it("falls back to Account <id> in the header when the account is missing", async () => {
    const missingLedger = { ...t.repos.ledger, getAccount: () => Promise.resolve(null) };
    renderPage({ ...t.repos, ledger: missingLedger } as Repositories);
    const heading = await screen.findByRole("heading", { level: 1, name: "Reconcile" });
    expect(
      await within(heading.closest("header") as HTMLElement).findByText(`Account ${checking.id}`),
    ).toBeTruthy();
  });

  it("unticking a cleared transaction restores the difference", async () => {
    const user = userEvent.setup();
    await postWithPayeeAndMemo();
    renderPage();
    const box = (await screen.findByLabelText(/Clear 2021-01-10/)) as HTMLInputElement;
    const diff = () => screen.getByTestId("reconcile-difference").textContent;
    await waitFor(() => expect(diff()).toBe("$0.00"));
    await user.click(box);
    await waitFor(() => expect(diff()).toBe("$7.00"));
    await user.click(box);
    await waitFor(() => expect(diff()).toBe("$0.00"));
    expect(box.checked).toBe(false);
  });

  it("keeps the saved ending balance in the preview while the entry is unparsable", async () => {
    const user = userEvent.setup();
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 100);
    renderPage();
    expect(await screen.findByText("Out of balance")).toBeTruthy();
    const input = screen.getByLabelText("Ending balance");
    await user.clear(input);
    await user.type(input, "x");
    await waitFor(() =>
      expect(screen.getByTestId("reconcile-difference").textContent).toBe("$1.00"),
    );
    expect(screen.queryByText("Balanced")).toBeNull();
    expect((screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
  it("treats an edited ending balance as dirty: Finish disabled and Record hidden", async () => {
    const user = userEvent.setup();
    await startOrResume(t.repos.ledger, checking.id, "2021-01-31", 0);
    renderPage();
    await screen.findByText("Balanced");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Record empty statement" })).not.toBeNull(),
    );
    await user.type(screen.getByLabelText("Ending balance"), "x");
    expect(screen.queryByRole("button", { name: "Record empty statement" })).toBeNull();
    expect((screen.getByRole("button", { name: "Finish" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});
