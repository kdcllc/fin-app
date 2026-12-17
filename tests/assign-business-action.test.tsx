// @vitest-environment jsdom
/** Register action "Business…" on a real in-memory book. All names are invented. */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  getTransactionBusiness,
  setBusinessAccounts,
  setCategoryBusiness,
  setTransactionBusiness,
  type Repositories,
} from "../src/core";
import { AssignBusinessAction } from "../src/modules/business/AssignBusinessAction";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let repos: Repositories;
let alpha: number;
let beta: number;
let txnId: number;
let otherTxnId: number;
let splitTxnId: number;
let catSupplies: number;
let catFood: number;

async function role(r: string) {
  return (
    await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [r])
  )[0].id;
}
async function txn(a: number, b: number) {
  return (
    await repos.ledger.insertTransaction({
      date: "2026-03-03",
      payee_id: null,
      splits: [
        { account_id: a, amount_cents: 1000 },
        { account_id: b, amount_cents: -1000 },
      ],
    })
  ).id;
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  const bank = (
    await repos.ledger.insertAccount({
      name: "Shop Bank",
      type: "ASSET",
      subtype: "bank",
      parent_id: await role("root_asset"),
    })
  ).id;
  const exp = (
    await repos.ledger.insertAccount({
      name: "Supplies",
      type: "EXPENSE",
      subtype: null,
      parent_id: await role("root_expense"),
    })
  ).id;
  alpha = (await createBusiness(repos, { name: "Alpha" })).id;
  beta = (await createBusiness(repos, { name: "Beta" })).id;
  await setBusinessAccounts(repos, alpha, [bank]);
  txnId = await txn(exp, bank);
  const cash = (
    await repos.ledger.insertAccount({
      name: "Wallet",
      type: "ASSET",
      subtype: "cash",
      parent_id: await role("root_asset"),
    })
  ).id;
  otherTxnId = await txn(exp, cash);
  catSupplies = exp;
  catFood = (
    await repos.ledger.insertAccount({
      name: "Groceries",
      type: "EXPENSE",
      subtype: null,
      parent_id: await role("root_expense"),
    })
  ).id;
  splitTxnId = (
    await repos.ledger.insertTransaction({
      date: "2026-03-04",
      payee_id: null,
      splits: [
        { account_id: exp, amount_cents: 1000 },
        { account_id: catFood, amount_cents: 500 },
        { account_id: cash, amount_cents: -1500 },
      ],
    })
  ).id;
});
afterEach(() => {
  cleanup();
  t.close();
});

function setup(over: Partial<React.ComponentProps<typeof AssignBusinessAction>> = {}) {
  const props = {
    repos,
    transactionId: txnId as number | null,
    refreshKey: 0,
    onStart: vi.fn(),
    onDialogOpenChange: vi.fn(),
    onDone: vi.fn(),
    ...over,
  };
  const view = render(<AssignBusinessAction {...props} />);
  return { props, view };
}
const button = () => screen.getByRole("button", { name: "Business…" }) as HTMLButtonElement;

describe("AssignBusinessAction", () => {
  it("is disabled with a reason when nothing is selected", async () => {
    setup({ transactionId: null });
    await screen.findByRole("button", { name: "Business…" });
    expect(button().disabled).toBe(true);
    expect(button().title).toBe("Select a transaction to assign it to a business");
  });

  it("is disabled with a reason when no business exists", async () => {
    await t.db.execute("UPDATE businesses SET archived = 1");
    setup();
    await waitFor(() => expect(button().title).toBe("Add a business first"));
    expect(button().disabled).toBe(true);
  });

  it("shows no button with no business at all, and none before the lookup answered", async () => {
    let answer: (list: never[]) => void = () => {};
    const spy = vi
      .spyOn(repos.businesses!, "listBusinesses")
      .mockReturnValueOnce(new Promise((r) => (answer = r)));
    setup();
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: "Business…" })).toBeNull();
    await act(async () => answer([]));
    expect(screen.queryByRole("button", { name: "Business…" })).toBeNull();
  });

  it("shows the button once the first business exists, when the register reloads", async () => {
    const spy = vi.spyOn(repos.businesses!, "listBusinesses").mockResolvedValueOnce([]);
    const { props, view } = setup();
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("button", { name: "Business…" })).toBeNull();
    spy.mockRestore();
    view.rerender(<AssignBusinessAction {...props} refreshKey={1} />);
    await screen.findByRole("button", { name: "Business…" });
  });

  it("names what Automatic means for this transaction", async () => {
    setup();
    await waitFor(() => expect(button().disabled).toBe(false));
    await userEvent.click(button());
    expect(
      await screen.findByRole("option", { name: "Automatic (Alpha, from the account)" }),
    ).toBeTruthy();
    cleanup();
    setup({ transactionId: otherTxnId });
    await waitFor(() => expect(button().disabled).toBe(false));
    await userEvent.click(button());
    expect(await screen.findByRole("option", { name: /Automatic \(not business/ })).toBeTruthy();
  });

  it("sets each choice and persists it", async () => {
    const { props } = setup();
    await waitFor(() => expect(button().disabled).toBe(false));
    const pick = async (value: string) => {
      await userEvent.click(button());
      await userEvent.selectOptions(await screen.findByRole("combobox"), value);
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
    };

    await pick(String(beta));
    await waitFor(() => expect(props.onDone).toHaveBeenLastCalledWith("Assigned to Beta."));
    expect((await getTransactionBusiness(repos, txnId)).override).toBe(beta);

    await pick("none");
    await waitFor(() => expect(props.onDone).toHaveBeenLastCalledWith("Marked as not business."));
    expect((await getTransactionBusiness(repos, txnId)).override).toBeNull();

    await pick("auto");
    await waitFor(() =>
      expect(props.onDone).toHaveBeenLastCalledWith("Business set to automatic."),
    );
    expect((await getTransactionBusiness(repos, txnId)).override).toBeUndefined();
    expect(props.onStart).toHaveBeenCalled();
  });

  it("follows the dialog rule on open, close and unmount", async () => {
    const { props, view } = setup();
    await waitFor(() => expect(button().disabled).toBe(false));
    await userEvent.click(button());
    expect(props.onDialogOpenChange).toHaveBeenLastCalledWith(true);
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(props.onDialogOpenChange).toHaveBeenLastCalledWith(false);
    await userEvent.click(button());
    expect(props.onDialogOpenChange).toHaveBeenLastCalledWith(true);
    view.unmount();
    expect(props.onDialogOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("says the businesses could not be loaded when the lookup fails", async () => {
    vi.spyOn(repos.businesses!, "listBusinesses").mockRejectedValue(new Error("db down"));
    setup();
    await waitFor(() => expect(button().title).toBe("The businesses could not be loaded"));
    expect(button().disabled).toBe(true);
  });

  it("shows a transaction assigned to an archived business as that business, and saves it as such", async () => {
    await setTransactionBusiness(repos, txnId, beta);
    await t.db.execute("UPDATE businesses SET archived = 1 WHERE id = ?", [beta]);
    const { props } = setup();
    await waitFor(() => expect(button().disabled).toBe(false));
    await userEvent.click(button());
    const select = (await screen.findByRole("combobox")) as HTMLSelectElement;
    expect(select.value).toBe(String(beta));
    expect(screen.getByRole("option", { name: "Beta (archived)" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(props.onDone).toHaveBeenLastCalledWith("Assigned to Beta."));
    expect((await getTransactionBusiness(repos, txnId)).override).toBe(beta);
  });

  it("never uses a lookup for an earlier selection", async () => {
    const { props, view } = setup();
    view.rerender(<AssignBusinessAction {...props} transactionId={otherTxnId} />);
    await act(async () => undefined);
    await waitFor(() => expect(button().disabled).toBe(false));
    await userEvent.click(button());
    expect(await screen.findByRole("option", { name: /Automatic \(not business/ })).toBeTruthy();
  });

  it("explains what categories decide for Automatic and says the choice covers the whole payment", async () => {
    await setCategoryBusiness(repos, [
      { account_id: catSupplies, choice: alpha },
      { account_id: catFood, choice: "never" },
    ]);
    setup({ transactionId: splitTxnId });
    await waitFor(() => expect(button().disabled).toBe(false));
    await userEvent.click(button());
    expect(
      await screen.findByRole("option", {
        name: "Automatic: Supplies to Alpha, Groceries not business, any other line not business",
      }),
    ).toBeTruthy();
    expect(screen.getByText(/applies to the whole payment/)).toBeTruthy();
  });

  it("lists a repeated category once and says what the account decides for other lines", async () => {
    await setCategoryBusiness(repos, [{ account_id: catFood, choice: "never" }]);
    const bank = (await repos.businessFinance.listBusinessAccounts(alpha))[0];
    const mixed = (
      await repos.ledger.insertTransaction({
        date: "2026-03-05",
        payee_id: null,
        splits: [
          { account_id: catSupplies, amount_cents: 1000 },
          { account_id: catFood, amount_cents: 300 },
          { account_id: catFood, amount_cents: 200 },
          { account_id: bank, amount_cents: -1500 },
        ],
      })
    ).id;
    setup({ transactionId: mixed });
    await waitFor(() => expect(button().disabled).toBe(false));
    await userEvent.click(button());
    expect(
      await screen.findByRole("option", {
        name: "Automatic: Groceries not business, any other line to Alpha (from the account)",
      }),
    ).toBeTruthy();
  });

  it("marks an archived business in the Automatic text", async () => {
    await setCategoryBusiness(repos, [{ account_id: catSupplies, choice: beta }]);
    await t.db.execute("UPDATE businesses SET archived = 1 WHERE id = ?", [beta]);
    setup({ transactionId: splitTxnId });
    await waitFor(() => expect(button().disabled).toBe(false));
    await userEvent.click(button());
    expect(
      await screen.findByRole("option", {
        name: /^Automatic: Supplies to Beta \(archived\), any other line/,
      }),
    ).toBeTruthy();
  });
});
