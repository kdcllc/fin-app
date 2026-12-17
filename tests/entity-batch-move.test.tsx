// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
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
  const target = await addAccount(t, "Fresh Target", "EXPENSE");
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
  return { bank, food, home, target, payee, simple, split };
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

async function moveTo(user: User, label: RegExp) {
  await user.click(screen.getByRole("button", { name: "Move to category…" }));
  const dialog = await screen.findByRole("dialog", { name: "Move to category" });
  await user.click(await within(dialog).findByRole("radio", { name: /Fresh Target/ }));
  await user.click(await within(dialog).findByRole("button", { name: label }));
}

describe("Move from the details of an entity", () => {
  it("moves one part of a split payment from a category pane, by split", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    const table = await open(user, "Categories", "Groceries");
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    await user.click(within(table).getByRole("checkbox", { name: /Select .*-04-02/ }));
    expect(screen.getByText("1 selected")).toBeTruthy();
    await moveTo(user, /Move 1 transaction/);
    await screen.findByText(/Moved 1 transaction/);
    const after = await splitsOf(t, ids.split);
    expect(after.find((s) => s.amount_cents === 1000)?.account_id).toBe(ids.target);
    expect(after.find((s) => s.amount_cents === 500)?.account_id).toBe(ids.home);
    // The selected category stays and its list refreshes: the moved part left it.
    expect(await screen.findByRole("table", { name: "Transactions for Groceries" })).toBeTruthy();
    expect(
      within(screen.getByRole("table", { name: "Transactions for Groceries" })).getAllByRole("row"),
    ).toHaveLength(2);
    expect(screen.queryByText("1 selected")).toBeNull();
  });

  it("moves from a payee by transaction and reports a split payment as skipped", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    const table = await open(user, "Payees", "Corner Market");
    await user.click(within(table).getByRole("checkbox", { name: /Select all rows/ }));
    expect(screen.getByText("2 selected")).toBeTruthy();
    await moveTo(user, /Move 1 transaction/);
    await screen.findByText(/Moved 1 transaction\. 1 skipped/);
    expect((await splitsOf(t, ids.simple))[0].account_id).toBe(ids.target);
    expect((await splitsOf(t, ids.split)).map((s) => s.account_id)).not.toContain(ids.target);
  });

  it("moves from an account by transaction", async () => {
    const user = userEvent.setup();
    const ids = await seed();
    const table = await open(user, "Accounts", "Main Checking");
    await user.click(within(table).getByRole("checkbox", { name: /Select .*-04-01/ }));
    await moveTo(user, /Move 1 transaction/);
    await screen.findByText(/Moved 1 transaction/);
    expect((await splitsOf(t, ids.simple)).map((s) => s.account_id)).toContain(ids.target);
  });

  it("clears the selection when another entity is chosen and offers no ticks in a read-only book", async () => {
    const user = userEvent.setup();
    await seed();
    const table = await open(user, "Categories", "Groceries");
    await user.click(within(table).getByRole("checkbox", { name: /Select all rows/ }));
    expect(screen.getByText("2 selected")).toBeTruthy();
    await user.click(screen.getByRole("option", { name: /Household/ }));
    await screen.findByRole("table", { name: "Transactions for Household" });
    expect(screen.queryByText(/^[1-9]\d* selected$/)).toBeNull();
    cleanup();
    const ro = await open(user, "Categories", "Groceries", true);
    expect(within(ro).queryAllByRole("checkbox")).toHaveLength(0);
  });
});
