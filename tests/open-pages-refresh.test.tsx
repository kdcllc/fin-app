// @vitest-environment jsdom
/**
 * A category move or edit on one screen must reach the pages that stay open beside it. A page
 * with an old row would write the old category back on its next save. All values are invented.
 */
import React, { useMemo, useState, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { formatLocalIsoDate, type Repositories } from "../src/core";
import { AccountChangesContext } from "../src/account-changes";
import { BillsGridPage } from "../src/pages/BillsGridPage";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { RegisterPage } from "../src/pages/RegisterPage";
import { openTestDb, type TestDb } from "./support/test-db";
import { addAccount, addTxn } from "./support/entities-fixture";

let t: TestDb;
beforeEach(() => {
  window.localStorage.setItem("finapp.bills.statusFilter", "[]"); // these tests cover other grid behavior
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

function Shell({ children }: { children: ReactNode }) {
  const [version, setVersion] = useState(0);
  const value = useMemo(() => ({ version, notify: () => setVersion((v) => v + 1) }), [version]);
  return <AccountChangesContext.Provider value={value}>{children}</AccountChangesContext.Provider>;
}

/** One 17.50 payment in Supplies, with `page` and the paying account's register both open. */
async function openBoth(page: (repos: Repositories) => ReactNode) {
  const user = userEvent.setup();
  const month = formatLocalIsoDate(new Date()).slice(0, 7);
  const bank = (await t.repos.accounts.insert({ name: "Everyday", kind: "checking", last4: null }))
    .id;
  const supplies = await addAccount(t, "Supplies", "EXPENSE");
  await addAccount(t, "Tools", "EXPENSE");
  const acme = (await t.repos.payees.insert({ name: "Acme Hardware" })).id;
  const tx = await addTxn(t, `${month}-02`, supplies, bank, 1750, acme);
  render(
    <Shell>
      <section aria-label="Page area">{page(t.repos)}</section>
      <section aria-label="Register area">
        <RegisterPage repos={t.repos} initialAccountId={bank} />
      </section>
    </Shell>,
  );
  const pageArea = within(await screen.findByRole("region", { name: "Page area" }));
  const register = within(screen.getByRole("region", { name: "Register area" }));
  await within(await register.findByRole("grid", { name: "Register" })).findByText("Supplies");
  const grid = () => within(register.getByRole("grid", { name: "Register" }));
  return { user, pageArea, register, grid, tx, monthIndex: Number(month.slice(5)) - 1 };
}

type User = ReturnType<typeof userEvent.setup>;

async function finishMove(user: User) {
  await user.click(await screen.findByRole("radio", { name: /Tools/ }));
  await user.click(await screen.findByRole("button", { name: "Move 1 transaction" }));
  await screen.findByText(/Moved 1 transaction/);
}

async function expectSavedIn(tx: number, memo: string, category: string) {
  await waitFor(async () =>
    expect(
      await t.db.select(
        `SELECT a.name FROM splits s JOIN accounts a ON a.id = s.account_id
           JOIN transactions x ON x.id = s.transaction_id
          WHERE x.id = ? AND x.memo = ? AND a.type = 'EXPENSE'`,
        [tx, memo],
      ),
    ).toEqual([{ name: category }]),
  );
}

async function openSupplies(user: User, pageArea: ReturnType<typeof within>) {
  await user.click(await pageArea.findByRole("tab", { name: "Categories" }));
  await user.click(await pageArea.findByRole("option", { name: /Supplies/ }));
  return within(await pageArea.findByRole("table", { name: "Transactions for Supplies" }));
}

it("a move in Manage Entities and its Undo reach an open register, and a later edit there keeps it", async () => {
  const { user, pageArea, register, grid, tx } = await openBoth((repos) => (
    <EntityManagementPage repos={repos} />
  ));
  const move = async () => {
    const table = await openSupplies(user, pageArea);
    await user.click(table.getByRole("checkbox", { name: /^Select \d/ }));
    await user.click(pageArea.getByRole("button", { name: "Move to category…" }));
    await finishMove(user);
    await waitFor(() => expect(grid().getByText("Tools")).toBeTruthy());
  };
  await move();
  await user.click(screen.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(grid().getByText("Supplies")).toBeTruthy());

  await move();
  await user.dblClick(grid().getByText("Acme Hardware"));
  await user.type(await register.findByLabelText("Edit memo"), "blue pens{Enter}");
  await expectSavedIn(tx, "blue pens", "Tools");
});

it("a transaction edited in Manage Entities shows in an open register", async () => {
  const { user, pageArea, grid } = await openBoth((repos) => (
    <EntityManagementPage repos={repos} />
  ));
  const table = await openSupplies(user, pageArea);
  await user.dblClick(table.getByText("Acme Hardware"));
  const dialog = within(await screen.findByRole("dialog", { name: "Edit transaction" }));
  await user.type(await dialog.findByLabelText(/Memo/), "green tape");
  await user.click(dialog.getByRole("button", { name: /Save/ }));
  await waitFor(() => expect(grid().getByText(/green tape/)).toBeTruthy());
});

it("a move in a register reaches the open Bills Grid, and a later edit there keeps it", async () => {
  const { user, pageArea, register, tx, monthIndex } = await openBoth((repos) => (
    <BillsGridPage repos={repos} />
  ));
  await pageArea.findAllByRole("button", { name: /^Open Acme Hardware/ });
  await user.click(register.getByRole("button", { name: "Select" }));
  await user.click(await register.findByRole("checkbox", { name: /Select all/i }));
  await user.click(register.getByRole("button", { name: "Move to category…" }));
  await finishMove(user);

  const cells = await pageArea.findAllByRole("button", { name: /^Open Acme Hardware/ });
  await user.click(cells[monthIndex]);
  await user.click(await pageArea.findByRole("button", { name: /^Edit/ }));
  await user.type(pageArea.getAllByLabelText(/memo/i)[0], "red string");
  await user.click(pageArea.getAllByRole("button", { name: /^Save/ })[0]);
  await expectSavedIn(tx, "red string", "Tools");
});
