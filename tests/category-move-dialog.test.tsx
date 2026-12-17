// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Repositories } from "../src/core";
import { ToastRegion } from "../src/components";
import { MoveToCategoryDialog } from "../src/pages/categories/MoveToCategoryDialog";
import { useCategoryMove } from "../src/pages/categories/useCategoryMove";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let bank: number;
let supplies: number;
let tools: number;
let closed: number;
let acme: number;
const tx: Record<string, number> = {};

async function category(name: string, parent: number) {
  return (await t.repos.ledger.insertAccount({ name, type: "EXPENSE", parent_id: parent })).id;
}

async function spend(date: string, cat: number, cents: number, state: "n" | "y" = "n") {
  const made = await t.repos.ledger.insertTransaction({
    date,
    payee_id: acme,
    splits: [
      { account_id: cat, amount_cents: cents },
      { account_id: bank, amount_cents: -cents, reconcile_state: state },
    ],
  });
  return made.id;
}

beforeEach(async () => {
  t = openTestDb();
  const root = (await t.repos.ledger.getSystemAccount("root_expense"))?.id as number;
  bank = (await t.repos.accounts.insert({ name: "Everyday", kind: "checking", last4: null })).id;
  supplies = await category("Supplies", root);
  tools = await category("Hand tools", await category("Equipment", root));
  closed = await category("Old stuff", root);
  acme = (await t.repos.payees.insert({ name: "Acme Hardware" })).id;
  tx.a = await spend("2024-03-02", supplies, 1250);
  tx.b = await spend("2025-06-10", supplies, 4000, "y");
  tx.c = await spend("2025-06-11", tools, 700);
  await t.repos.ledger.updateAccount(closed, { archived: true });
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  t.close();
});

function open(
  selection: { transactionIds: number[] },
  onConfirm = async () => {},
  repos: Repositories = t.repos,
) {
  return render(
    <MoveToCategoryDialog
      open
      repos={repos}
      selection={selection}
      onConfirm={onConfirm}
      onClose={() => {}}
    />,
  );
}

describe("MoveToCategoryDialog", () => {
  it("lists open categories by full path, searchable, never closed ones", async () => {
    const user = userEvent.setup();
    open({ transactionIds: [tx.a] });
    await screen.findByRole("radio", { name: /Equipment : Hand tools/ });
    expect(screen.queryByRole("radio", { name: /Old stuff/ })).toBeNull();
    await user.type(screen.getByLabelText("Find a category"), "hand");
    expect(screen.getAllByRole("radio")).toHaveLength(1);
  });

  it("shows count, total, years, reconciled and the action on the button", async () => {
    const user = userEvent.setup();
    open({ transactionIds: [tx.a, tx.b, tx.c] });
    const target = await screen.findByRole("radio", { name: /Equipment : Hand tools/ });
    const button = screen.getByRole("button", { name: /^Move/ }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByText("Choose a category to move to.")).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: /^Supplies$/ }));
    // The 700-cent one is in another category; the two Supplies ones are already there.
    await screen.findByRole("button", { name: "Move 1 transaction" });
    expect(screen.getByText(/2 are already in this category/)).toBeTruthy();
    await user.click(target);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Move 2 transactions" })).toBeTruthy(),
    );
    expect(screen.getByText(/5,250|52\.50/)).toBeTruthy();
    expect(screen.getByText(/years 2024, 2025/)).toBeTruthy();
    expect(screen.getByText(/1 reconciled transaction moves too and stays/)).toBeTruthy();
    expect(screen.getByText(/business and tax reports can change/)).toBeTruthy();
  });

  it("disables the button with a reason when nothing can move", async () => {
    const user = userEvent.setup();
    open({ transactionIds: [tx.a] });
    await user.click(await screen.findByRole("radio", { name: /^Supplies$/ }));
    expect(
      await screen.findByText("Nothing in the selection can move to this category."),
    ).toBeTruthy();
    expect((screen.getByRole("button", { name: "Move" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("groups a split payment under its own reason in plain words", async () => {
    const user = userEvent.setup();
    const root = (await t.repos.ledger.getSystemAccount("root_expense"))?.id as number;
    const other = await category("Fuel", root);
    const split = (
      await t.repos.ledger.insertTransaction({
        date: "2025-07-01",
        payee_id: null,
        splits: [
          { account_id: supplies, amount_cents: 300 },
          { account_id: other, amount_cents: 200 },
          { account_id: bank, amount_cents: -500 },
        ],
      })
    ).id;
    open({ transactionIds: [tx.a, split] });
    await user.click(await screen.findByRole("radio", { name: /Hand tools/ }));
    expect(await screen.findByText(/1 split payment stays as it is: open it/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Move 1 transaction" })).toBeTruthy();
  });

  it("offers the payee checkbox unticked with the payee count and keeps errors in the dialog", async () => {
    const user = userEvent.setup();
    open({ transactionIds: [tx.a, tx.b] }, async () => {
      throw new Error("The book is busy.");
    });
    await user.click(await screen.findByRole("radio", { name: /Hand tools/ }));
    const box = (await screen.findByRole("checkbox", {
      name: /Also use this category for these payees from now on \(1 payee\)/,
    })) as HTMLInputElement;
    expect(box.checked).toBe(false);
    await user.click(box);
    await user.click(screen.getByRole("button", { name: "Move 2 transactions" }));
    // Errors stay in the dialog and the button works again.
    expect(await screen.findByText("The book is busy.")).toBeTruthy();
  });

  it("passes the target and payee choice to onConfirm", async () => {
    const user = userEvent.setup();
    const calls: Array<[number, boolean]> = [];
    open({ transactionIds: [tx.a] }, async (...args) => {
      calls.push(args as unknown as [number, boolean]);
    });
    await user.click(await screen.findByRole("radio", { name: /Hand tools/ }));
    await user.click(await screen.findByRole("checkbox", { name: /Also use this category/ }));
    await user.click(screen.getByRole("button", { name: "Move 1 transaction" }));
    await waitFor(() => expect(calls).toEqual([[tools, true]]));
  });

  it("leaves payee defaults alone while the checkbox is unticked", async () => {
    const user = userEvent.setup();
    const calls: unknown[] = [];
    open({ transactionIds: [tx.a] }, async (...args: unknown[]) => {
      calls.push(args);
    });
    await user.click(await screen.findByRole("radio", { name: /Hand tools/ }));
    await user.click(await screen.findByRole("button", { name: "Move 1 transaction" }));
    await waitFor(() => expect(calls).toEqual([[tools, false]]));
  });

  it("the plan does not write: nothing moved before confirming", async () => {
    const user = userEvent.setup();
    open({ transactionIds: [tx.a] });
    await user.click(await screen.findByRole("radio", { name: /Hand tools/ }));
    await screen.findByRole("button", { name: "Move 1 transaction" });
    const rows = await t.db.select<{ account_id: number }>(
      "SELECT account_id FROM splits WHERE transaction_id = ? AND amount_cents > 0",
      [tx.a],
    );
    expect(rows[0].account_id).toBe(supplies);
  });
});

function TwoMoves() {
  const move = useCategoryMove({ repos: t.repos, onChanged: () => {} });
  return (
    <>
      <button onClick={() => move.openMove({ transactionIds: [tx.a] })}>first</button>
      <button onClick={() => move.openMove({ transactionIds: [tx.b] })}>second</button>
      {move.element}
    </>
  );
}

describe("useCategoryMove", () => {
  it("gives a second move with the same message its own full Undo time", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(
      <ToastRegion>
        <TwoMoves />
      </ToastRegion>,
    );
    const move = async (opener: string) => {
      fireEvent.click(screen.getByText(opener));
      fireEvent.click(await screen.findByRole("radio", { name: /Hand tools/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Move 1 transaction" }));
      await waitFor(() => expect(screen.queryByRole("radio")).toBeNull());
    };
    await move("first");
    await act(() => vi.advanceTimersByTimeAsync(12000));
    await move("second");
    // 12 s + 8 s is past the first move's 15 s window; 8 s leaves room for slow machines, where
    // real time also passes (shouldAdvanceTime).
    await act(() => vi.advanceTimersByTimeAsync(8000));
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await screen.findByText("Undone: 1 transaction restored.");
    const rows = await t.db.select<{ account_id: number }>(
      "SELECT account_id FROM splits WHERE transaction_id IN (?, ?) AND amount_cents > 0 ORDER BY transaction_id",
      [tx.a, tx.b],
    );
    // Only the last move is undone.
    expect(rows.map((r) => r.account_id)).toEqual([tools, supplies]);
  });
});
