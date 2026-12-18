// @vitest-environment jsdom
/**
 * The Register find box narrows the shown rows (payee, memos, check #, account names and paths,
 * amount; case- and accent-insensitive, every word must match) without changing balances or the
 * footer, and the register answers `findRequest` and `focusRequest` from the shell. The clock is
 * pinned to 2026-12-16; all data is invented.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { postTransaction, type LedgerAccount, type NewSplit, type Transaction } from "../src/core";
import { RegisterPage } from "../src/pages/RegisterPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let checking: LedgerAccount;
let otherBank: LedgerAccount;
let cafe: LedgerAccount;
let fuel: LedgerAccount;
let shop: Transaction;
let garage: Transaction;
let dinner: Transaction;
let old: Transaction;
let elsewhere: Transaction;

async function sys(role: "root_asset" | "root_expense") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

async function post(
  date: string,
  memo: string,
  splits: NewSplit[],
  extra: { payee_id?: number; check_number?: string } = {},
): Promise<Transaction> {
  return postTransaction(t.repos.ledger, { date, memo, splits, ...extra });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 16, 12, 0, 0));
  t = openTestDb();
  const ledger = t.repos.ledger;
  const asset = (await sys("root_asset")).id;
  checking = await ledger.insertAccount({
    name: "Checking F",
    type: "ASSET",
    subtype: "bank",
    parent_id: asset,
  });
  otherBank = await ledger.insertAccount({
    name: "Other Bank F",
    type: "ASSET",
    subtype: "bank",
    parent_id: asset,
  });
  const household = await ledger.insertAccount({
    name: "Household F",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  cafe = await ledger.insertAccount({
    name: "Café Supplies",
    type: "EXPENSE",
    parent_id: household.id,
  });
  fuel = await ledger.insertAccount({ name: "Fuel", type: "EXPENSE", parent_id: household.id });
  const corner = await t.repos.payees.insert({ name: "Corner Store" });
  const northwind = await t.repos.payees.insert({ name: "Northwind Garage" });

  shop = await post(
    "2026-12-03",
    "weekly shop",
    [
      { account_id: cafe.id, amount_cents: 4510 },
      { account_id: checking.id, amount_cents: -4510 },
    ],
    { payee_id: corner.id },
  );
  garage = await post(
    "2026-12-05",
    "oil change",
    [
      { account_id: fuel.id, amount_cents: 12345 },
      { account_id: checking.id, amount_cents: -12345 },
    ],
    { payee_id: northwind.id, check_number: "1042" },
  );
  dinner = await post("2026-12-07", "split dinner", [
    { account_id: cafe.id, amount_cents: 2000, memo: "dessert crème" },
    { account_id: fuel.id, amount_cents: 1000, memo: "parking" },
    { account_id: checking.id, amount_cents: -3000 },
  ]);
  old = await post(
    "2026-10-02",
    "old purchase",
    [
      { account_id: fuel.id, amount_cents: 999 },
      { account_id: checking.id, amount_cents: -999 },
    ],
    { payee_id: corner.id },
  );
  elsewhere = await post("2026-12-04", "elsewhere", [
    { account_id: fuel.id, amount_cents: 500 },
    { account_id: otherBank.id, amount_cents: -500 },
  ]);
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

const findBox = () => screen.getByLabelText("Find in register") as HTMLInputElement;
const rowOf = (tx: Transaction) =>
  document.querySelector<HTMLElement>(`tr[data-transaction-id="${tx.id}"]`);
const shownIds = () =>
  Array.from(document.querySelectorAll<HTMLElement>("tr[data-transaction-id]")).map((el) =>
    Number(el.dataset.transactionId),
  );

async function openRegister(props: Partial<React.ComponentProps<typeof RegisterPage>> = {}) {
  const view = render(<RegisterPage repos={t.repos} initialAccountId={checking.id} {...props} />);
  await screen.findByTestId(`balance-${dinner.id}`);
  return view;
}

function find(text: string) {
  fireEvent.change(findBox(), { target: { value: text } });
}

async function expectShown(...txs: Transaction[]) {
  await waitFor(() => expect(shownIds().sort()).toEqual(txs.map((tx) => tx.id).sort()));
}

describe("register find box", () => {
  it("sits in the register toolbar as a search field", async () => {
    await openRegister();
    const box = findBox();
    expect(box.type).toBe("search");
    expect(box.placeholder).toBe("Find payee, memo, amount…");
    expect(box.closest('[role="toolbar"]')?.getAttribute("aria-label")).toBe("Register actions");
  });

  it("filters by payee and keeps true balances and footer totals", async () => {
    await openRegister();
    const balanceBefore = screen.getByTestId(`balance-${garage.id}`).textContent;
    const footer = () => screen.getByLabelText("Register summary").textContent;
    await waitFor(() => expect(footer()).toContain("Present"));
    const footerBefore = footer();
    find("northwind");
    await expectShown(garage);
    expect(screen.getByTestId(`balance-${garage.id}`).textContent).toBe(balanceBefore);
    expect(footer()).toBe(footerBefore);
    expect(screen.getByText("Showing 1 of 3 transactions")).toBeTruthy();
    // The blank entry row always shows.
    expect(screen.getByLabelText("New memo")).toBeTruthy();
  });

  it("filters by transaction memo, split memo and check number", async () => {
    await openRegister();
    find("oil");
    await expectShown(garage);
    find("parking");
    await expectShown(dinner);
    find("1042");
    await expectShown(garage);
  });

  it("filters by account name and path on the row's splits", async () => {
    await openRegister();
    find("household f:fuel");
    await expectShown(garage, dinner);
    find("Household F : Café");
    await expectShown(shop, dinner);
  });

  it("filters by amount, as typed or as shown", async () => {
    await openRegister();
    find("45.10");
    await expectShown(shop);
    find("$123.45");
    await expectShown(garage);
    find("30");
    await expectShown(dinner);
    // A signed amount is not shown text; it matches the amount column by value.
    find("-45.10");
    await expectShown(shop);
  });

  it("ignores case and accents, and every word must match", async () => {
    await openRegister();
    find("CAFE");
    await expectShown(shop, dinner);
    find("creme");
    await expectShown(dinner);
    find("corner weekly");
    await expectShown(shop);
  });

  it("shows an empty state with Clear when nothing matches", async () => {
    await openRegister();
    find("corner oil");
    await expectShown();
    expect(screen.getByText("No transactions match “corner oil”.")).toBeTruthy();
    expect(screen.queryByText(/^Showing/)).toBeNull();
    expect(screen.getByLabelText("New memo")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await expectShown(shop, garage, dinner);
    expect(findBox().value).toBe("");
    expect(screen.queryByText(/No transactions match/)).toBeNull();
  });

  it("clears with Esc in the box and with the count line's Clear", async () => {
    const user = userEvent.setup();
    await openRegister();
    await user.type(findBox(), "oil");
    await expectShown(garage);
    await user.keyboard("{Escape}");
    expect(findBox().value).toBe("");
    await expectShown(shop, garage, dinner);
    find("weekly");
    await expectShown(shop);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(findBox().value).toBe("");
    expect(screen.queryByText(/^Showing/)).toBeNull();
  });

  it("keeps the row being edited inline visible when it stops matching", async () => {
    const user = userEvent.setup();
    await openRegister();
    await user.click(rowOf(shop) as HTMLElement);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(await screen.findByLabelText("Edit memo")).toBeTruthy();
    find("oil");
    // The edited row (its entry form) stays where it was; the other rows follow the find text.
    await expectShown(shop, garage);
    expect(rowOf(dinner)).toBeNull();
    expect(screen.getByLabelText("Edit memo")).toBeTruthy();
    expect(screen.getByText("Showing 2 of 3 transactions")).toBeTruthy();
  });

  it("drops ticks on rows the find text hides", async () => {
    const user = userEvent.setup();
    await openRegister();
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("checkbox", { name: "Select transaction on 2026-12-03" }));
    await user.click(screen.getByRole("checkbox", { name: "Select transaction on 2026-12-05" }));
    expect(screen.getByText("2 selected")).toBeTruthy();
    find("oil");
    await waitFor(() => expect(screen.getByText("1 selected")).toBeTruthy());
    find("");
    await expectShown(shop, garage, dinner);
    expect(screen.getByText("1 selected")).toBeTruthy();
  });

  it("clears the find text when the account changes", async () => {
    const view = await openRegister();
    find("oil");
    await expectShown(garage);
    view.rerender(<RegisterPage repos={t.repos} initialAccountId={otherBank.id} />);
    await screen.findByTestId(`balance-${elsewhere.id}`);
    expect(findBox().value).toBe("");
  });
});

describe("register find and focus requests", () => {
  it("findRequest focuses the find box and selects its text", async () => {
    const view = await openRegister();
    find("garage");
    expect(document.activeElement).not.toBe(findBox());
    view.rerender(<RegisterPage repos={t.repos} initialAccountId={checking.id} findRequest={1} />);
    await waitFor(() => expect(document.activeElement).toBe(findBox()));
    expect(findBox().selectionStart).toBe(0);
    expect(findBox().selectionEnd).toBe("garage".length);
    (document.activeElement as HTMLElement).blur();
    view.rerender(<RegisterPage repos={t.repos} initialAccountId={checking.id} findRequest={2} />);
    await waitFor(() => expect(document.activeElement).toBe(findBox()));
  });

  it("focusRequest on first mount selects and focuses the row once rows load", async () => {
    await openRegister({ focusRequest: { transactionId: garage.id, seq: 1 } });
    await waitFor(() => expect(document.activeElement).toBe(rowOf(garage)));
    expect(rowOf(garage)?.getAttribute("aria-selected")).toBe("true");
  });

  it("focusRequest clears dates outside the range and the find text", async () => {
    const view = await openRegister();
    find("oil");
    await expectShown(garage);
    view.rerender(
      <RegisterPage
        repos={t.repos}
        initialAccountId={checking.id}
        focusRequest={{ transactionId: old.id, seq: 1 }}
      />,
    );
    await waitFor(() => expect(document.activeElement).toBe(rowOf(old)));
    expect((screen.getByLabelText("From date") as HTMLInputElement).value).toBe("");
    expect(findBox().value).toBe("");
    expect(rowOf(old)?.getAttribute("aria-selected")).toBe("true");
    // A row inside the range keeps the dates as they are.
    view.rerender(
      <RegisterPage
        repos={t.repos}
        initialAccountId={checking.id}
        focusRequest={{ transactionId: shop.id, seq: 2 }}
      />,
    );
    await waitFor(() => expect(document.activeElement).toBe(rowOf(shop)));
  });

  it("focusRequest refuses while an entry is unsaved and keeps it", async () => {
    const user = userEvent.setup();
    const view = await openRegister();
    await user.type(screen.getByLabelText("New memo"), "draft");
    view.rerender(
      <RegisterPage
        repos={t.repos}
        initialAccountId={checking.id}
        focusRequest={{ transactionId: shop.id, seq: 1 }}
      />,
    );
    expect(await screen.findByText("Finish or cancel the open entry first.")).toBeTruthy();
    expect((screen.getByLabelText("New memo") as HTMLInputElement).value).toBe("draft");
    expect(rowOf(shop)?.getAttribute("aria-selected")).toBe("false");
  });

  it("focusRequest reports a transaction that is not in this account", async () => {
    await openRegister({ focusRequest: { transactionId: elsewhere.id, seq: 1 } });
    expect(await screen.findByText("That transaction was not found in this account.")).toBeTruthy();
    expect(document.querySelector('tr[aria-selected="true"]')).toBeNull();
    expect((screen.getByLabelText("From date") as HTMLInputElement).value).toBe("2026-12-01");
  });
});
