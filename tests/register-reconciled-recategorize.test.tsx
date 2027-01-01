// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { postTransaction, type LedgerAccount, type Transaction } from "../src/core";
import { RegisterPage } from "../src/pages/RegisterPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let checking: LedgerAccount;
let groceries: LedgerAccount;
let fuel: LedgerAccount;
let tx: Transaction;

async function sys(role: "root_asset" | "root_expense") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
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
  checking = await ledger.insertAccount({
    name: "Checking R",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await sys("root_asset")).id,
  });
  groceries = await ledger.insertAccount({
    name: "Groceries R",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  fuel = await ledger.insertAccount({
    name: "Fuel R",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  tx = await postTransaction(ledger, {
    date: "2020-04-01",
    memo: "Pump",
    splits: [
      { account_id: groceries.id, amount_cents: 700 },
      { account_id: checking.id, amount_cents: -700, reconcile_state: "y" },
    ],
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

const toolbarButton = (name: string) =>
  within(screen.getByRole("toolbar", { name: "Register actions" })).getByRole("button", { name });

async function openEdit(user: ReturnType<typeof userEvent.setup>, accountId = checking.id) {
  render(<RegisterPage repos={t.repos} initialAccountId={accountId} />);
  showAllDatesSoon();
  const date = await screen.findByText("2020-04-01");
  await user.click(date);
  await user.click(toolbarButton("Edit"));
  await screen.findByLabelText("Edit memo");
}

describe("Register: recategorize a reconciled entry in place", () => {
  it("saves a new category without a dialog and keeps the split reconciled", async () => {
    const user = userEvent.setup();
    await openEdit(user);
    expect(screen.queryByRole("dialog")).toBeNull();
    const transfer = screen.getByLabelText("Edit transfer");
    await user.clear(transfer);
    await user.type(transfer, "Fuel R");
    await user.click(toolbarButton("Enter"));
    await waitFor(() => expect(screen.queryByLabelText("Edit memo")).toBeNull());
    // UXP-B37: the recategorize leaves the amount and running balance of the row untouched.
    const row = (await screen.findByText("Fuel R", { selector: "td, td *" })).closest("tr")!;
    expect(within(row).getByText("-$7.00")).toBeTruthy();
    expect(within(row).getAllByText("$7.00").length).toBeGreaterThan(0);
    const stored = (await t.repos.ledger.getTransaction(tx.id))!;
    expect(stored.splits.find((s) => s.account_id === fuel.id)?.amount_cents).toBe(700);
    expect(stored.splits.find((s) => s.account_id === checking.id)?.reconcile_state).toBe("y");
    expect(stored.splits.some((s) => s.account_id === groceries.id)).toBe(false);
  });

  it("locks date and amounts with a linked hint and offers Un-reconcile", async () => {
    const user = userEvent.setup();
    await openEdit(user);
    const hint = screen.getByText(
      "Reconciled — only the category, payee, memo and check number can change.",
    );
    expect(hint.id).not.toBe("");
    for (const label of ["Edit date", "Edit deposit", "Edit withdrawal"]) {
      const el = screen.getByLabelText(label) as HTMLInputElement;
      expect(el.disabled).toBe(true);
      expect(el.getAttribute("aria-describedby") ?? "").toContain(hint.id);
    }
    expect((screen.getByLabelText("Edit transfer") as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByLabelText("Edit memo") as HTMLInputElement).disabled).toBe(false);
    await user.click(
      screen.getByRole("button", { name: "Need to change the amount or date? Un-reconcile" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Un-reconcile this transaction\?/)).toBeTruthy();
  });

  it("names only the category, payee and memo when the register has no Check # column", async () => {
    const user = userEvent.setup();
    await openEdit(user, groceries.id);
    expect(screen.queryByText("Check #")).toBeNull();
    expect(
      screen.getByText("Reconciled — only the category, payee and memo can change."),
    ).toBeTruthy();
  });

  it("locks the reconciled split's account and amounts in split view", async () => {
    const user = userEvent.setup();
    await openEdit(user);
    await user.click(toolbarButton("Split"));
    const first = (await screen.findByLabelText("Edit split 1 account")) as HTMLInputElement;
    const second = screen.getByLabelText("Edit split 2 account") as HTMLInputElement;
    expect(first.value).toBe("Checking R");
    expect(first.disabled).toBe(true);
    expect(second.value).toContain("Groceries R");
    expect(second.disabled).toBe(false);
    expect((screen.getByLabelText("Edit split 1 deposit") as HTMLInputElement).disabled).toBe(true);
  });

  it("locks the transfer when the other split is the reconciled one", async () => {
    const user = userEvent.setup();
    await t.db.execute("UPDATE splits SET reconcile_state='n' WHERE transaction_id = ?", [tx.id]);
    await t.db.execute(
      "UPDATE splits SET reconcile_state='y' WHERE transaction_id = ? AND account_id = ?",
      [tx.id, groceries.id],
    );
    await openEdit(user);
    expect((screen.getByLabelText("Edit transfer") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("Edit date") as HTMLInputElement).disabled).toBe(true);
    // This register's split is not reconciled: no Un-reconcile button, guidance instead.
    expect(screen.queryByRole("button", { name: /Un-reconcile/ })).toBeNull();
    const note = screen.getByText(/Reconciled in another account — un-reconcile it there/);
    expect(note.id).not.toBe("");
    // UXP-B38: the guidance is read with every locked field.
    for (const label of ["Edit date", "Edit deposit", "Edit withdrawal", "Edit transfer"]) {
      expect(screen.getByLabelText(label).getAttribute("aria-describedby") ?? "").toContain(
        note.id,
      );
    }
  });

  it("says the row changed and keeps the edit open when it became reconciled elsewhere", async () => {
    const user = userEvent.setup();
    await t.db.execute("UPDATE splits SET reconcile_state='n' WHERE transaction_id = ?", [tx.id]);
    await openEdit(user);
    // Reconciled elsewhere after the editor opened (draft is not in reconciled mode).
    await t.db.execute("UPDATE splits SET reconcile_state='y' WHERE transaction_id = ?", [tx.id]);
    const amount = screen.getByLabelText("Edit withdrawal");
    await user.clear(amount);
    await user.type(amount, "9.00");
    await user.click(toolbarButton("Enter"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("This transaction was changed somewhere else.");
    expect(screen.getByLabelText("Edit memo")).toBeTruthy();
    const stored = (await t.repos.ledger.getTransaction(tx.id))!;
    expect(stored.splits.find((s) => s.account_id === checking.id)?.amount_cents).toBe(-700);
  });

  it("changing the dates never leaves an unlocked edit of a reconciled entry (UXP-B32)", async () => {
    const user = userEvent.setup();
    await openEdit(user);
    expect((screen.getByLabelText("Edit date") as HTMLInputElement).disabled).toBe(true);
    const from = screen.getByLabelText("From date");
    fireEvent.change(from, { target: { value: "2020-01-01" } });
    fireEvent.blur(from);
    // The edit closes with the new dates (it is not carried over in another state)...
    await waitFor(() => expect(screen.queryByLabelText("Edit date")).toBeNull());
    // ...and opening it again shows the same locked fields.
    await user.click(await screen.findByText("2020-04-01"));
    await user.click(toolbarButton("Edit"));
    expect((await screen.findByLabelText("Edit date")) as HTMLInputElement).toHaveProperty(
      "disabled",
      true,
    );
    expect((screen.getByLabelText("Edit withdrawal") as HTMLInputElement).disabled).toBe(true);
  });

  describe("Un-reconcile from the inline action", () => {
    async function typeEdits(user: ReturnType<typeof userEvent.setup>) {
      await openEdit(user);
      const memo = screen.getByLabelText("Edit memo");
      await user.clear(memo);
      await user.type(memo, "Typed memo");
      const payee = screen.getByLabelText("Edit description");
      await user.clear(payee);
      await user.type(payee, "Typed payee");
      await user.type(screen.getByLabelText("Edit check number"), "777");
      const transfer = screen.getByLabelText("Edit transfer");
      await user.clear(transfer);
      await user.type(transfer, "Fuel R");
    }
    const unreconcileButton = () =>
      screen.getByRole("button", { name: "Need to change the amount or date? Un-reconcile" });

    it("keeps the edit open, unlocked and focused on the date with typed values carried over", async () => {
      const user = userEvent.setup();
      await typeEdits(user);
      await user.click(unreconcileButton());
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("button", { name: "Confirm un-reconcile" }));
      await waitFor(() =>
        expect((screen.getByLabelText("Edit date") as HTMLInputElement).disabled).toBe(false),
      );
      expect((screen.getByLabelText("Edit withdrawal") as HTMLInputElement).disabled).toBe(false);
      await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("Edit date")));
      expect((screen.getByLabelText("Edit check number") as HTMLInputElement).value).toBe("777");
      expect((screen.getByLabelText("Edit memo") as HTMLInputElement).value).toBe("Typed memo");
      expect((screen.getByLabelText("Edit description") as HTMLInputElement).value).toBe(
        "Typed payee",
      );
      expect((screen.getByLabelText("Edit transfer") as HTMLInputElement).value).toContain(
        "Fuel R",
      );
    });

    it("Escape on the Un-reconcile button cancels the edit like anywhere else in the row (UXP-B36)", async () => {
      const user = userEvent.setup();
      await openEdit(user);
      unreconcileButton().focus();
      expect(document.activeElement).toBe(unreconcileButton());
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByLabelText("Edit memo")).toBeNull());
    });

    it("a failed re-read after un-reconcile still refreshes the rows (UXP-B43)", async () => {
      const user = userEvent.setup();
      await openEdit(user);
      await user.click(unreconcileButton());
      const dialog = await screen.findByRole("dialog");
      const real = t.repos.ledger.getTransaction.bind(t.repos.ledger);
      // Reads work until the un-reconcile is stored; the first read after it fails, once.
      let failed = false;
      vi.spyOn(t.repos.ledger, "getTransaction").mockImplementation(async (id) => {
        const stored = await real(id);
        const unreconciled = stored?.splits.some(
          (sp) => sp.account_id === checking.id && sp.reconcile_state === "c",
        );
        if (unreconciled && !failed) {
          failed = true;
          throw new Error("read failed");
        }
        return stored;
      });
      await user.click(within(dialog).getByRole("button", { name: "Confirm un-reconcile" }));
      await screen.findByText(/read failed/);
      vi.restoreAllMocks();
      expect(
        (await real(tx.id))!.splits.find((s) => s.account_id === checking.id)?.reconcile_state,
      ).toBe("c");
      // Closing the edit shows the row with the new state (cleared), not the stale reconciled one.
      screen.getByLabelText("Edit memo").focus();
      await user.keyboard("{Escape}");
      await screen.findByLabelText("Reconcile state c for transaction on 2020-04-01");
    });

    it("does not pull focus to the date of a later edit when the split stays locked (UXP-B42)", async () => {
      const user = userEvent.setup();
      // The other account's split stays reconciled, so the edit stays locked after un-reconcile.
      await t.db.execute(
        "UPDATE splits SET reconcile_state='y' WHERE transaction_id = ? AND account_id = ?",
        [tx.id, groceries.id],
      );
      await postTransaction(t.repos.ledger, {
        date: "2020-04-02",
        memo: "Second",
        splits: [
          { account_id: fuel.id, amount_cents: 300 },
          { account_id: checking.id, amount_cents: -300 },
        ],
      });
      await openEdit(user);
      await user.click(unreconcileButton());
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("button", { name: "Confirm un-reconcile" }));
      await screen.findByText("Transaction un-reconciled.");
      expect((screen.getByLabelText("Edit date") as HTMLInputElement).disabled).toBe(true);
      screen.getByLabelText("Edit memo").focus();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByLabelText("Edit memo")).toBeNull());
      await user.click(screen.getByText("2020-04-02"));
      await user.click(toolbarButton("Edit"));
      const memo = (await screen.findByLabelText("Edit memo")) as HTMLInputElement;
      await user.clear(memo);
      await user.type(memo, "Typed in one go");
      expect(memo.value).toBe("Typed in one go");
      expect(document.activeElement).toBe(memo);
    });

    it("cancelling the confirm keeps the typed memo and the locked state", async () => {
      const user = userEvent.setup();
      await typeEdits(user);
      await user.click(unreconcileButton());
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect((screen.getByLabelText("Edit memo") as HTMLInputElement).value).toBe("Typed memo");
      expect((screen.getByLabelText("Edit date") as HTMLInputElement).disabled).toBe(true);
    });
  });
});
