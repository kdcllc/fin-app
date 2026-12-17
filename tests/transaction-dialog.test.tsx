// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createManualPayment,
  postTransaction,
  updateTransaction,
  type Transaction,
} from "../src/core";
import { EditTransactionDialog } from "../src/pages/transactions/EditTransactionDialog";
import { RegisterPage } from "../src/pages/RegisterPage";
import { BookReadOnlyContext } from "../src/book-access";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

type User = ReturnType<typeof userEvent.setup>;

async function root(role: "root_asset" | "root_expense") {
  const a = await t.repos.ledger.getSystemAccount(role);
  if (a === null) throw new Error(role);
  return a;
}

async function seedLedger() {
  const bank = await t.repos.ledger.insertAccount({
    name: "Dialog Bank",
    type: "ASSET",
    subtype: "bank",
    parent_id: (await root("root_asset")).id,
  });
  const food = await t.repos.ledger.insertAccount({
    name: "Dialog Food",
    type: "EXPENSE",
    parent_id: (await root("root_expense")).id,
  });
  const payee = await t.repos.payees.insert({ name: "Dialog Shop" });
  const tx = await postTransaction(t.repos.ledger, {
    date: "2020-02-01",
    payee_id: payee.id,
    memo: "Weekly",
    splits: [
      { account_id: food.id, amount_cents: 3000 },
      { account_id: bank.id, amount_cents: -3000 },
    ],
  });
  return { bank, food, payee, tx };
}

const typeInto = async (user: User, el: HTMLElement, text: string) => {
  await user.clear(el);
  await user.type(el, text);
};

describe("EditTransactionDialog: new payment", () => {
  async function openNew(user: User, onSaved = vi.fn()) {
    render(
      <EditTransactionDialog
        repos={t.repos}
        transactionId={null}
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "New payment" });
    await within(dialog).findByLabelText("Amount");
    void user;
    return { dialog, onSaved };
  }

  it("stores what createManualPayment stores, with and without a category", async () => {
    const user = userEvent.setup();
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const cat = await t.repos.categories.insert({ name: "Utilities" });
    const payee = await t.repos.payees.insert({ name: "Power Co" });
    for (const withCategory of [true, false]) {
      const { dialog, onSaved } = await openNew(user);
      await typeInto(user, within(dialog).getByLabelText("Payee"), "Power Co");
      await user.selectOptions(within(dialog).getByLabelText("Account"), String(checking.id));
      if (withCategory)
        await user.selectOptions(within(dialog).getByLabelText("Category"), String(cat.id));
      await fireEvent.change(within(dialog).getByLabelText("Date"), {
        target: { value: "2026-11-02" },
      });
      await user.type(within(dialog).getByLabelText("Amount"), "1,234.50");
      await user.click(within(dialog).getByRole("button", { name: "Save payment" }));
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
      const dialogTx = (await t.repos.ledger.getTransaction(onSaved.mock.calls[0][0]))!;
      const direct = await createManualPayment(t.repos, {
        payee_id: payee.id,
        account_id: checking.id,
        category_id: withCategory ? cat.id : null,
        date: "2026-11-02",
        amount_cents: 123450,
      });
      const directTx = (await t.repos.ledger.getTransaction(direct.id))!;
      const shape = (x: Transaction) => ({
        date: x.date,
        payee_id: x.payee_id,
        memo: x.memo,
        check_number: x.check_number ?? null,
        splits: x.splits.map((s) => [s.account_id, s.amount_cents]).sort(),
      });
      expect(shape(dialogTx)).toEqual(shape(directTx));
      cleanup();
    }
  });
});

describe("EditTransactionDialog: check number", () => {
  it("offers the check number for an account that has one and stores it", async () => {
    const user = userEvent.setup();
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const onSaved = vi.fn();
    render(
      <EditTransactionDialog
        repos={t.repos}
        transactionId={null}
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "New payment" });
    await within(dialog).findByLabelText("Amount");
    expect(within(dialog).queryByLabelText("Check number")).toBeNull();
    await typeInto(user, within(dialog).getByLabelText("Payee"), "Check Payee");
    await user.selectOptions(within(dialog).getByLabelText("Account"), String(checking.id));
    await user.type(await within(dialog).findByLabelText("Check number"), "1042");
    await user.type(within(dialog).getByLabelText("Amount"), "9");
    await user.click(within(dialog).getByRole("button", { name: "Save payment" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect((await t.repos.ledger.getTransaction(onSaved.mock.calls[0][0]))?.check_number).toBe(
      "1042",
    );
  });
});

describe("EditTransactionDialog: conflict", () => {
  it("keeps typed text, writes nothing, creates no payee, and Reload shows the stored version", async () => {
    const user = userEvent.setup();
    const s = await seedLedger();
    render(
      <EditTransactionDialog
        repos={t.repos}
        transactionId={s.tx.id}
        onSaved={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
    const memo = await within(dialog).findByLabelText("Memo");
    await typeInto(user, memo, "typed");
    await typeInto(user, within(dialog).getByLabelText("Payee"), "Never Created");
    const stored = (await t.repos.ledger.getTransaction(s.tx.id))!;
    await updateTransaction(t.repos.ledger, s.tx.id, {
      date: stored.date,
      payee_id: stored.payee_id,
      memo: "elsewhere",
      splits: stored.splits.map((x) => ({
        account_id: x.account_id,
        amount_cents: x.amount_cents,
      })),
    });
    await user.click(within(dialog).getByRole("button", { name: "Save transaction" }));
    await within(dialog).findByText(/This transaction was changed somewhere else\./);
    expect((within(dialog).getByLabelText("Memo") as HTMLInputElement).value).toBe("typed");
    expect((await t.repos.ledger.getTransaction(s.tx.id))?.memo).toBe("elsewhere");
    expect((await t.repos.payees.list({ includeArchived: true })).map((p) => p.name)).toEqual([
      "Dialog Shop",
    ]);
    await user.click(within(dialog).getByRole("button", { name: "Reload" }));
    await waitFor(() =>
      expect((within(dialog).getByLabelText("Memo") as HTMLInputElement).value).toBe("elsewhere"),
    );
  });
});

describe("Register: Edit in dialog", () => {
  async function openRegister(user: User, readOnly = false) {
    const s = await seedLedger();
    render(
      <BookReadOnlyContext.Provider value={readOnly}>
        <RegisterPage repos={t.repos} initialAccountId={s.bank.id} />
      </BookReadOnlyContext.Provider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Show all dates" }));
    void user;
    return s;
  }
  const rowOf = async (text: string) =>
    (await screen.findByText(text)).closest("tr") as HTMLElement;

  it("is disabled without a selected row and in a read-only book", async () => {
    const user = userEvent.setup();
    await openRegister(user, true);
    const button = (await screen.findByRole("button", {
      name: "Edit in dialog",
    })) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await user.click(await rowOf("Weekly"));
    expect(button.disabled).toBe(true);
  });

  it("saves, keeps the selection, reloads and turns page shortcuts off while open", async () => {
    const user = userEvent.setup();
    const s = await openRegister(user);
    const button = (await screen.findByRole("button", {
      name: "Edit in dialog",
    })) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await user.click(await rowOf("Weekly"));
    await user.click(button);
    const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
    expect(button.disabled).toBe(true);
    await typeInto(user, await within(dialog).findByLabelText("Memo"), "Changed in dialog");
    await user.click(within(dialog).getByRole("button", { name: "Save transaction" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Edit transaction" })).toBeNull(),
    );
    const row = await rowOf("Changed in dialog");
    expect(row.getAttribute("aria-selected")).toBe("true");
    expect((await t.repos.ledger.getTransaction(s.tx.id))?.memo).toBe("Changed in dialog");
    await waitFor(() => expect(button.disabled).toBe(false));
  });

  it("asks before dropping unsaved row edits", async () => {
    const user = userEvent.setup();
    await openRegister(user);
    await user.click(await rowOf("Weekly"));
    await user.click(screen.getByRole("button", { name: "Edit" }));
    const memo = (await screen.findAllByLabelText(/memo$/i)).find(
      (el) => (el as HTMLInputElement).value === "Weekly",
    ) as HTMLElement;
    await typeInto(user, memo, "half typed");
    await user.click(screen.getByRole("button", { name: "Edit in dialog" }));
    expect(await screen.findByText("Discard changes?")).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Edit transaction" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Discard" }));
    await screen.findByRole("dialog", { name: "Edit transaction" });
  });
});
