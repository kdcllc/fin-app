// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
