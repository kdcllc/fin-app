// @vitest-environment jsdom
/**
 * Cross-feature flows for the redesigned Manage Entities (goal manage-entities-redesign,
 * task 05): categories in Needs review, tax categories added, a move, a merge and its undo,
 * all seen in the Business tax report; and a move made on Payments seen in Manage Entities
 * and the register. Every name, date and amount is invented; the database is in memory.
 */
import React, { useMemo, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  businessTaxReport,
  formatLocalIsoDate,
  listCategoryPurposes,
  setBusinessAccounts,
} from "../src/core";
import { AccountChangesContext } from "../src/account-changes";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { PaymentsPage } from "../src/pages/PaymentsPage";
import { RegisterPage } from "../src/pages/RegisterPage";
import { openTestDb, type TestDb } from "./support/test-db";
import { addAccount, addBusiness, addTxn, YEAR } from "./support/entities-fixture";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

type User = ReturnType<typeof userEvent.setup>;

const report = () => businessTaxReport(t.repos, alphaId, { year: YEAR, basis: "cash" });
let alphaId = 0;

async function lineTotals() {
  const r = await report();
  return {
    lines: Object.fromEntries(r.lines.map((l) => [l.line_key, l.total_cents])),
    unassigned: r.unassigned.map((u) => [u.label, u.total_cents]),
    expense: r.expense_cents,
  };
}

async function categoryOf(txId: number): Promise<number> {
  return (
    await t.db.select<{ account_id: number }>(
      "SELECT s.account_id FROM splits s JOIN accounts a ON a.id = s.account_id WHERE s.transaction_id = ? AND a.type = 'EXPENSE'",
      [txId],
    )
  )[0].account_id;
}

describe("Needs review to the Business tax report", () => {
  it("adds tax categories, moves one transaction, merges a category, and Undo returns the earlier report", async () => {
    const user: User = userEvent.setup();
    alphaId = await addBusiness(t, "Alpha Works");
    const bank = await addAccount(t, "Alpha Checking", "ASSET");
    await setBusinessAccounts(t.repos, alphaId, [bank]);
    const paper = await addAccount(t, "Paper Goods", "EXPENSE");
    const ink = await addAccount(t, "Printer Ink", "EXPENSE");
    const paperTx = await addTxn(t, `${YEAR}-01-05`, paper, bank, 4200);
    const inkTx = await addTxn(t, `${YEAR}-01-06`, ink, bank, 3300);

    render(<EntityManagementPage repos={t.repos} />);
    await user.click(await screen.findByRole("tab", { name: "Categories" }));
    const list = () => screen.getByRole("listbox", { name: "Categories" });

    // Nothing is sorted yet: both imported-style categories wait under Needs review.
    await screen.findByRole("option", { name: /Paper Goods/ });
    const before = await listCategoryPurposes(t.repos);
    expect(before.find((r) => r.account_id === paper)?.purpose).toEqual({ kind: "review" });
    expect(before.find((r) => r.account_id === ink)?.purpose).toEqual({ kind: "review" });
    expect(within(list()).getByRole("button", { name: /Needs review/ }).textContent).toMatch(/2/);
    const untouched = await lineTotals();
    expect(untouched.lines).toEqual({});

    // Add two tax categories for the business through the dialog.
    await user.click(within(list()).getAllByRole("button", { name: "Add tax categories…" })[0]);
    const dialog = await screen.findByRole("dialog", { name: "Add tax categories" });
    await within(dialog).findByRole("list", { name: "Tax lines" });
    await user.click(within(dialog).getByRole("checkbox", { name: /^Line 8 / }));
    await user.click(within(dialog).getByRole("checkbox", { name: /^Line 9 / }));
    await user.click(within(dialog).getByRole("button", { name: "Create 2 categories" }));
    await screen.findByText(/Added 2 tax categories to Alpha Works/);

    const rows = (await listCategoryPurposes(t.repos)).filter(
      (r) => r.purpose.kind === "business" && r.tax_line?.line_key,
    );
    expect(rows).toHaveLength(2);
    const [first, second] = rows;
    expect(first.tax_line?.line_key).not.toBe(second.tax_line?.line_key);
    expect((await lineTotals()).lines).toEqual({});

    // Move the paper transaction onto the first new category.
    await user.click(await screen.findByRole("option", { name: /Paper Goods/ }));
    await user.click(
      await screen.findByRole("checkbox", { name: new RegExp(`^Select ${YEAR}-01-05`) }),
    );
    await user.click(screen.getByRole("button", { name: "Move to category…" }));
    await user.click(await screen.findByRole("radio", { name: new RegExp(`^${first.name}$`) }));
    await user.click(await screen.findByRole("button", { name: "Move 1 transaction" }));
    await screen.findByText(/Moved 1 transaction/);
    expect(await categoryOf(paperTx)).toBe(first.account_id);
    const afterMove = await lineTotals();
    expect(afterMove.lines[first.tax_line?.line_key as string]).toBe(4200);
    expect(afterMove.lines[second.tax_line?.line_key as string]).toBeUndefined();

    // Merge Printer Ink into the second new category.
    await user.click(await screen.findByRole("option", { name: /Printer Ink/ }));
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Merge into…" }));
    const merge = await screen.findByRole("dialog", { name: "Merge categories" });
    await user.selectOptions(within(merge).getByLabelText("Merge into"), String(second.account_id));
    await within(merge).findByText(/1 transaction/);
    await user.click(within(merge).getByRole("button", { name: "Merge categories" }));
    const mergedNote = await screen.findByText(/Merged 1 category into/);
    expect(await categoryOf(inkTx)).toBe(second.account_id);
    const afterMerge = await lineTotals();
    expect(afterMerge.lines).toEqual({
      [first.tax_line?.line_key as string]: 4200,
      [second.tax_line?.line_key as string]: 3300,
    });
    expect(afterMerge.expense).toBe(7500);

    // Undo of the merge returns the report as it was after the move.
    // An earlier move toast may still be up: use the Undo next to the merge message.
    let toast: HTMLElement | null = mergedNote;
    while (toast !== null && within(toast).queryByRole("button", { name: "Undo" }) === null) {
      toast = toast.parentElement;
    }
    await user.click(within(toast as HTMLElement).getByRole("button", { name: "Undo" }));
    await screen.findByText(/Undone: 1 transaction restored/);
    expect(await categoryOf(inkTx)).toBe(ink);
    expect(await lineTotals()).toEqual(afterMove);
  });
});

function Shell({ children }: { children: ReactNode }) {
  const [version, setVersion] = useState(0);
  const value = useMemo(() => ({ version, notify: () => setVersion((v) => v + 1) }), [version]);
  return <AccountChangesContext.Provider value={value}>{children}</AccountChangesContext.Provider>;
}

describe("A move made on Payments", () => {
  it("shows in the open Manage Entities page and in the register", async () => {
    const user: User = userEvent.setup();
    const month = formatLocalIsoDate(new Date()).slice(0, 7);
    const bank = (
      await t.repos.accounts.insert({ name: "Everyday", kind: "checking", last4: null })
    ).id;
    const supplies = await addAccount(t, "Supplies", "EXPENSE");
    const tools = await addAccount(t, "Tools", "EXPENSE");
    const acme = (await t.repos.payees.insert({ name: "Acme Hardware" })).id;
    const tx = await addTxn(t, `${month}-02`, supplies, bank, 1750, acme);
    // Name, not id: the register shows the category name next to the payee.

    render(
      <Shell>
        <section aria-label="Payments area">
          <PaymentsPage repos={t.repos} />
        </section>
        <section aria-label="Entities area">
          <EntityManagementPage repos={t.repos} />
        </section>
      </Shell>,
    );
    const entities = within(await screen.findByRole("region", { name: "Entities area" }));
    const payments = within(screen.getByRole("region", { name: "Payments area" }));
    await user.click(await entities.findByRole("tab", { name: "Categories" }));
    await user.click(await entities.findByRole("option", { name: /Supplies/ }));
    const entityRows = () =>
      entities.queryByRole("table", { name: "Transactions for Supplies" }) ??
      entities.queryByRole("grid", { name: "Transactions for Supplies" });
    await waitFor(() => expect(entityRows()).toBeTruthy());
    expect(within(entityRows() as HTMLElement).getAllByRole("row")).toHaveLength(2);

    await user.click(await payments.findByRole("checkbox", { name: /Select all rows/ }));
    await user.click(payments.getByRole("button", { name: "Move to category…" }));
    await user.click(await screen.findByRole("radio", { name: /Tools/ }));
    await user.click(await screen.findByRole("button", { name: "Move 1 transaction" }));
    await payments.findByText(/Moved 1 transaction/);
    expect(await categoryOf(tx)).toBe(tools);

    // The open page's list followed the move: Supplies has no activity left, Tools has it.
    await waitFor(() => expect(entities.queryByRole("option", { name: /Supplies/ })).toBeNull());
    // So did the open details: the moved transaction is gone from Supplies.
    await waitFor(() => expect(entityRows()).toBeNull());
    const toolsOption = await entities.findByRole("option", { name: /Tools/ });
    expect(within(toolsOption).getByText(/1 tx/)).toBeTruthy();
    await user.click(toolsOption);
    const toolsRows = await entities.findByRole("table", { name: "Transactions for Tools" });
    await waitFor(() => expect(within(toolsRows).getAllByRole("row")).toHaveLength(2));
    expect(within(toolsRows).getByText(/17\.50/)).toBeTruthy();

    // The register of the paying account names the new category.
    cleanup();
    render(<RegisterPage repos={t.repos} initialAccountId={bank} />);
    const grid = await screen.findByRole("grid", { name: "Register" });
    await waitFor(() => expect(within(grid).getByText("Tools")).toBeTruthy());
    expect(within(grid).queryByText("Supplies")).toBeNull();
  });
});
