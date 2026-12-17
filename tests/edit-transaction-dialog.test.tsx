// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { BookReadOnlyContext } from "../src/book-access";
import { openTestDb, type TestDb } from "./support/test-db";
import { addAccount, addTxn, splitsOf, YEAR } from "./support/entities-fixture";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

type User = ReturnType<typeof userEvent.setup>;

async function seed() {
  const bank = await addAccount(t, "Main Checking", "ASSET");
  const food = await addAccount(t, "Groceries", "EXPENSE");
  const home = await addAccount(t, "Household", "EXPENSE");
  const payee = await t.repos.payees.insert({ name: "Corner Market" });
  const simple = await addTxn(t, `${YEAR}-04-01`, food, bank, 3000, payee.id);
  const split = (
    await t.repos.ledger.insertTransaction({
      date: `${YEAR}-04-02`,
      payee_id: payee.id,
      splits: [
        { account_id: food, amount_cents: 1000 },
        { account_id: home, amount_cents: 500 },
        { account_id: bank, amount_cents: -1500 },
      ],
    })
  ).id;
  return { bank, food, home, payee, simple, split };
}

async function open(user: User, tab: string, entity: string, readOnly = false) {
  render(
    <BookReadOnlyContext.Provider value={readOnly}>
      <EntityManagementPage repos={t.repos} />
    </BookReadOnlyContext.Provider>,
  );
  await user.click(await screen.findByRole("tab", { name: tab }));
  await user.click(await screen.findByRole("option", { name: new RegExp(entity) }));
  return screen.findByRole("table", { name: `Transactions for ${entity}` });
}

const rowOf = (table: HTMLElement, date: string) =>
  within(table)
    .getAllByRole("row")
    .find((r) => r.textContent?.includes(date)) as HTMLElement;

const dialogNow = () => screen.findByRole("dialog", { name: "Edit transaction" });

describe("Edit transaction dialog", () => {
  it("edits a simple transaction from a payee pane and keeps the selection", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    const table = await open(user, "Payees", "Corner Market");
    await user.dblClick(rowOf(table, `${YEAR}-04-01`));
    const dialog = await dialogNow();
    expect((within(dialog).getByLabelText("Withdrawal") as HTMLInputElement).value).toBe("30.00");
    await user.clear(within(dialog).getByLabelText("Memo"));
    await user.type(within(dialog).getByLabelText("Memo"), "weekly shop");
    await user.selectOptions(within(dialog).getByLabelText("Category"), "Household");
    await user.click(within(dialog).getByRole("button", { name: "Save transaction" }));
    await screen.findByText("Transaction saved.");
    const row = (
      await t.db.select<{ memo: string }>("SELECT memo FROM transactions WHERE id = ?", [
        ids.simple,
      ])
    )[0];
    expect(row.memo).toBe("weekly shop");
    expect((await splitsOf(t, ids.simple)).map((s) => s.account_id).sort()).toEqual(
      [ids.bank, ids.home].sort(),
    );
    expect(
      screen.getByRole("option", { name: /Corner Market/ }).getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("opens with Enter on a focused row", async () => {
    const user = userEvent.setup();
    await seed();
    const table = await open(user, "Payees", "Corner Market");
    rowOf(table, `${YEAR}-04-01`).focus();
    await user.keyboard("{Enter}");
    expect(await dialogNow()).toBeTruthy();
  });

  it("removes the row and says so when the category change takes it out of the list", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    const table = await open(user, "Categories", "Groceries");
    await user.dblClick(rowOf(table, `${YEAR}-04-01`));
    const dialog = await dialogNow();
    await user.selectOptions(within(dialog).getByLabelText("Category"), "Household");
    await user.click(within(dialog).getByRole("button", { name: "Save transaction" }));
    await screen.findByText(/no longer in this list for “Groceries”/);
    expect((await splitsOf(t, ids.simple)).map((s) => s.account_id)).toContain(ids.home);
    await waitFor(() =>
      expect(
        within(screen.getByRole("table", { name: "Transactions for Groceries" })).queryByText(
          `${YEAR}-04-01`,
        ),
      ).toBeNull(),
    );
  });

  it("edits the lines of a split payment", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    const table = await open(user, "Categories", "Groceries");
    await user.dblClick(rowOf(table, `${YEAR}-04-02`));
    const dialog = await dialogNow();
    expect(within(dialog).getByText("Split lines")).toBeTruthy();
    await user.type(within(dialog).getByLabelText("Memo 1"), "bulk");
    await user.click(within(dialog).getByRole("button", { name: "Save transaction" }));
    await screen.findByText("Transaction saved.");
    const memos = await t.db.select<{ memo: string | null }>(
      "SELECT memo FROM splits WHERE transaction_id = ? ORDER BY id",
      [ids.split],
    );
    expect(memos.map((m) => m.memo)).toContain("bulk");
    expect((await splitsOf(t, ids.split)).map((s) => s.amount_cents)).toEqual([1000, 500, -1500]);
  });

  it("moves the bank line of a split payment to another account", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    const second = await addAccount(t, "Second Checking", "ASSET");
    const table = await open(user, "Payees", "Corner Market");
    await user.dblClick(rowOf(table, `${YEAR}-04-02`));
    const line = await within(await dialogNow()).findByLabelText("Account 3");
    const option = within(line).getByRole("option", { name: /Second Checking/ });
    await user.selectOptions(line, option);
    await user.click(screen.getByRole("button", { name: "Save transaction" }));
    await screen.findByText("Transaction saved.");
    expect((await splitsOf(t, ids.split)).map((s) => [s.account_id, s.amount_cents])).toEqual([
      [ids.food, 1000],
      [ids.home, 500],
      [second, -1500],
    ]);
  });

  it("keeps the payee when another one has the same name in other letters", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    const other = await t.repos.payees.insert({ name: "CORNER MARKET" });
    const table = await open(user, "Payees", "Corner Market");
    await user.dblClick(rowOf(table, `${YEAR}-04-01`));
    await user.type(await within(await dialogNow()).findByLabelText("Memo"), "weekly shop");
    await user.click(screen.getByRole("button", { name: "Save transaction" }));
    await screen.findByText("Transaction saved.");
    const row = await t.repos.ledger.getTransaction(ids.simple);
    expect(row).toMatchObject({ payee_id: ids.payee.id, memo: "weekly shop" });
    expect(other.id).not.toBe(ids.payee.id);
  });

  it("locks date, amount and the reconciled account when reconciled, but not the category", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    await t.db.execute(
      "UPDATE splits SET reconcile_state = 'y' WHERE transaction_id = ? AND account_id = ?",
      [ids.simple, ids.bank],
    );
    const table = await open(user, "Accounts", "Main Checking");
    await user.dblClick(rowOf(table, `${YEAR}-04-01`));
    const dialog = await dialogNow();
    expect(
      within(dialog).getByText(
        /Reconciled — only the category, payee, memo and check number can change/,
      ),
    ).toBeTruthy();
    expect((within(dialog).getByLabelText("Date") as HTMLInputElement).disabled).toBe(true);
    expect((within(dialog).getByLabelText("Withdrawal") as HTMLInputElement).disabled).toBe(true);
    expect((within(dialog).getByLabelText("Account") as HTMLSelectElement).disabled).toBe(true);
    await user.selectOptions(within(dialog).getByLabelText("Category"), "Household");
    await user.click(within(dialog).getByRole("button", { name: "Save transaction" }));
    await screen.findByText("Transaction saved.");
    const stored = await splitsOf(t, ids.simple);
    expect(stored.map((s) => `${s.account_id}:${s.amount_cents}`).sort()).toEqual(
      [`${ids.home}:3000`, `${ids.bank}:-3000`].sort(),
    );
  });

  it("keeps an invalid amount in the dialog and stores nothing", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    const table = await open(user, "Payees", "Corner Market");
    await user.dblClick(rowOf(table, `${YEAR}-04-01`));
    const dialog = await dialogNow();
    await user.clear(within(dialog).getByLabelText("Withdrawal"));
    await user.type(within(dialog).getByLabelText("Withdrawal"), "abc");
    await user.click(within(dialog).getByRole("button", { name: "Save transaction" }));
    expect(await within(dialog).findByText(/Enter the amount as a dollar amount/)).toBeTruthy();
    expect((await splitsOf(t, ids.simple)).map((s) => s.amount_cents)).toEqual([3000, -3000]);
  });

  it("asks before closing with unsaved edits", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    const table = await open(user, "Payees", "Corner Market");
    await user.dblClick(rowOf(table, `${YEAR}-04-01`));
    const dialog = await dialogNow();
    await user.type(within(dialog).getByLabelText("Memo"), "draft");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    const confirm = await screen.findByRole("dialog", { name: "Discard changes?" });
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("dialog", { name: "Edit transaction" })).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "Discard changes?" })).getByRole("button", {
        name: "Discard",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const memo = (
      await t.db.select<{ memo: string | null }>("SELECT memo FROM transactions WHERE id = ?", [
        ids.simple,
      ])
    )[0].memo;
    expect(memo ?? "").toBe("");
  });

  it("does nothing on double-click in a read-only book", async () => {
    const user = userEvent.setup();
    await seed();
    const table = await open(user, "Payees", "Corner Market", true);
    await user.dblClick(rowOf(table, `${YEAR}-04-01`));
    expect(screen.queryByRole("dialog", { name: "Edit transaction" })).toBeNull();
  });
});
