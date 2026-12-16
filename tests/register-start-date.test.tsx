// @vitest-environment jsdom
/**
 * The Register opens on the first day of the current month: account switching resets the dates,
 * "Show all dates" clears them, an empty range says so, balances ignore the dates, and a save
 * outside the shown dates says so. The clock is pinned to 2026-12-16; all data is invented.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { postTransaction, type LedgerAccount, type Transaction } from "../src/core";
import { RegisterPage } from "../src/pages/RegisterPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let checking: LedgerAccount;
let savings: LedgerAccount;
let empty: LedgerAccount;
let groceries: LedgerAccount;
let old: Transaction;
let thisMonth: Transaction;

async function sys(role: "root_asset" | "root_expense") {
  const account = await t.repos.ledger.getSystemAccount(role);
  if (account === null) throw new Error(`missing ${role}`);
  return account;
}

async function spend(date: string, amount: number, from: LedgerAccount) {
  return postTransaction(t.repos.ledger, {
    date,
    memo: `Spend ${amount}`,
    splits: [
      { account_id: groceries.id, amount_cents: amount },
      { account_id: from.id, amount_cents: -amount },
    ],
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 16, 12, 0, 0));
  t = openTestDb();
  const ledger = t.repos.ledger;
  const asset = (await sys("root_asset")).id;
  checking = await ledger.insertAccount({
    name: "Checking D",
    type: "ASSET",
    subtype: "bank",
    parent_id: asset,
  });
  savings = await ledger.insertAccount({
    name: "Savings D",
    type: "ASSET",
    subtype: "savings",
    parent_id: asset,
  });
  empty = await ledger.insertAccount({
    name: "Empty D",
    type: "ASSET",
    subtype: "bank",
    parent_id: asset,
  });
  groceries = await ledger.insertAccount({
    name: "Groceries D",
    type: "EXPENSE",
    parent_id: (await sys("root_expense")).id,
  });
  old = await spend("2026-10-05", 1000, checking);
  thisMonth = await spend("2026-12-05", 2500, checking);
  await spend("2026-11-05", 700, savings);
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

const from = () => screen.getByLabelText("From date") as HTMLInputElement;
const to = () => screen.getByLabelText("To date") as HTMLInputElement;
const showAll = () => screen.getByRole("button", { name: "Show all dates" }) as HTMLButtonElement;
const balanceOf = (tx: Transaction) => screen.findByTestId(`balance-${tx.id}`);

describe("register start date", () => {
  it("opens on the first day of the current month with no To date", async () => {
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    expect(from().value).toBe("2026-12-01");
    expect(to().value).toBe("");
    expect(screen.queryByTestId(`balance-${old.id}`)).toBeNull();
  });

  it("keeps the balances: earlier rows count and the footer totals ignore the dates", async () => {
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    // 1000 + 2500 spent in total; the shown row carries the earlier balance.
    expect((await balanceOf(thisMonth)).textContent).toBe("-$35.00");
    const footer = screen.getByRole("contentinfo", { name: "Register summary" });
    await waitFor(() => expect(within(footer).getByText("Present")).toBeTruthy());
    expect(footer.textContent).toContain("-$35.00");
  });

  it("resets to the current month when another account is shown, and keeps user dates on reload", async () => {
    const view = render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    fireEvent.change(from(), { target: { value: "2026-10-01" } });
    fireEvent.change(to(), { target: { value: "2026-11-30" } });
    await balanceOf(old);
    // A reload of the same account (a new repos object does not reload; a save does).
    view.rerender(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    expect(from().value).toBe("2026-10-01");
    expect(to().value).toBe("2026-11-30");

    view.rerender(<RegisterPage repos={t.repos} initialAccountId={savings.id} />);
    await waitFor(() => expect(from().value).toBe("2026-12-01"));
    expect(to().value).toBe("");
  });

  it("resets when another account is chosen in the picker", async () => {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} />);
    const picker = await screen.findByLabelText("Register account");
    await user.selectOptions(picker, String(checking.id));
    await balanceOf(thisMonth);
    fireEvent.change(from(), { target: { value: "2026-10-01" } });
    await user.selectOptions(picker, String(savings.id));
    await waitFor(() => expect(from().value).toBe("2026-12-01"));
    expect(to().value).toBe("");
  });

  it("keeps the user's dates through a reload after a save", async () => {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    fireEvent.change(from(), { target: { value: "2026-12-02" } });
    await user.type(screen.getByLabelText("New transfer"), "Groceries D");
    await user.type(screen.getByLabelText("New withdrawal"), "1.00");
    await user.click(screen.getByRole("button", { name: /^Enter/ }));
    await screen.findByText(/Transaction added/);
    expect(from().value).toBe("2026-12-02");
  });
});

describe("Show all dates", () => {
  it("clears both dates, and is disabled with a reason when both are empty", async () => {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    fireEvent.change(to(), { target: { value: "2026-12-31" } });
    expect(showAll().disabled).toBe(false);
    expect(showAll().getAttribute("aria-describedby")).toBeNull();

    await user.click(showAll());
    await balanceOf(old);
    expect(from().value).toBe("");
    expect(to().value).toBe("");
    expect(showAll().disabled).toBe(true);
    const reason = document.getElementById(showAll().getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toMatch(/Both dates are empty/);
  });
});

describe("empty range", () => {
  it("says there are no transactions in the shown dates and offers Show all dates", async () => {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    fireEvent.change(from(), { target: { value: "2027-01-01" } });
    await screen.findByText("No transactions in the shown dates");
    // the entry row stays available
    expect(screen.getByLabelText("New date")).toBeTruthy();
    const buttons = screen.getAllByRole("button", { name: "Show all dates" });
    expect(buttons.length).toBe(2);
    await user.click(buttons[1]);
    await balanceOf(old);
    expect(from().value).toBe("");
  });

  it("keeps the plain text for an account with no transactions at all", async () => {
    render(<RegisterPage repos={t.repos} initialAccountId={empty.id} />);
    await screen.findByRole("grid", { name: "Register" });
    await screen.findByText("No transactions");
    expect(
      screen.getByText("Add a transaction in the entry row, or widen the date range."),
    ).toBeTruthy();
    expect(screen.queryByText("No transactions in the shown dates")).toBeNull();
  });
});

describe("saving outside the shown dates", () => {
  async function save(date: string) {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    fireEvent.change(screen.getByLabelText("New date"), { target: { value: date } });
    await user.type(screen.getByLabelText("New transfer"), "Groceries D");
    await user.type(screen.getByLabelText("New withdrawal"), "1.00");
    await user.click(screen.getByRole("button", { name: /^Enter/ }));
    return user;
  }

  it("says the transaction was saved and is outside the shown dates", async () => {
    await save("2026-09-01");
    const status = await screen.findByText(/Transaction added\./);
    expect(status.textContent).toBe("Transaction added. It is outside the shown dates.");
  });

  it("says nothing extra for a date inside the shown range", async () => {
    await save("2026-12-10");
    const status = await screen.findByText(/Transaction added\./);
    expect(status.textContent).toBe("Transaction added.");
  });

  it.each([
    ["2026-12-20", "Transaction added."],
    ["2026-12-21", "Transaction added. It is outside the shown dates."],
    ["2026-12-01", "Transaction added."],
    ["2026-11-30", "Transaction added. It is outside the shown dates."],
  ])("with 2026-12-01 to 2026-12-20 shown, a save dated %s says %s", async (date, message) => {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    fireEvent.change(to(), { target: { value: "2026-12-20" } });
    fireEvent.change(screen.getByLabelText("New date"), { target: { value: date } });
    await user.type(screen.getByLabelText("New transfer"), "Groceries D");
    await user.type(screen.getByLabelText("New withdrawal"), "1.00");
    await user.click(screen.getByRole("button", { name: /^Enter/ }));
    expect((await screen.findByText(/Transaction added\./)).textContent).toBe(message);
  });
});

describe("month rollover of untouched dates", () => {
  const nextMonth = () => vi.setSystemTime(new Date(2027, 0, 10, 9, 0, 0));
  const focusWindow = () => act(() => void window.dispatchEvent(new Event("focus")));

  it("moves the default From date to the new month when the window gets focus", async () => {
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    nextMonth();
    focusWindow();
    await waitFor(() => expect(from().value).toBe("2027-01-01"));
    expect(to().value).toBe("");
  });

  it("moves it when a hidden register tab is shown again", async () => {
    render(
      <div data-testid="tab" hidden>
        <RegisterPage repos={t.repos} initialAccountId={checking.id} />
      </div>,
    );
    await waitFor(() => expect(from().value).toBe("2026-12-01"));
    nextMonth();
    act(() => screen.getByTestId("tab").removeAttribute("hidden"));
    await waitFor(() => expect(from().value).toBe("2027-01-01"));
  });

  it("moves it and the blank entry date when the tab change itself re-renders the page", async () => {
    const page = (hidden: boolean) => (
      <div hidden={hidden}>
        <RegisterPage repos={t.repos} initialAccountId={checking.id} />
      </div>
    );
    const view = render(page(false));
    await balanceOf(thisMonth);
    view.rerender(page(true));
    nextMonth();
    view.rerender(page(false));
    await waitFor(() => expect(from().value).toBe("2027-01-01"));
    expect((screen.getByLabelText("New date") as HTMLInputElement).value).toBe("2027-01-10");
    const cancel = screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(true);
  });

  it("does nothing within the same month", async () => {
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    vi.setSystemTime(new Date(2026, 11, 28, 9, 0, 0));
    focusWindow();
    expect(from().value).toBe("2026-12-01");
  });

  it("leaves dates the user changed alone", async () => {
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    fireEvent.change(from(), { target: { value: "2026-12-02" } });
    nextMonth();
    focusWindow();
    expect(from().value).toBe("2026-12-02");
  });

  it("leaves a user-set To date alone", async () => {
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    fireEvent.change(to(), { target: { value: "2026-12-31" } });
    nextMonth();
    focusWindow();
    expect(from().value).toBe("2026-12-01");
  });

  it("waits while an entry row has text", async () => {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    await user.type(screen.getByLabelText("New memo"), "typing");
    nextMonth();
    focusWindow();
    expect(from().value).toBe("2026-12-01");
  });

  it("waits while an edit is open", async () => {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    await user.dblClick(
      within(screen.getByTestId(`balance-${thisMonth.id}`).closest("tr")!).getByText("2026-12-05"),
    );
    await screen.findByLabelText("Edit memo");
    nextMonth();
    focusWindow();
    expect(from().value).toBe("2026-12-01");
  });
});

describe("Show all dates focus", () => {
  it("leaves keyboard focus in the From date field from the toolbar button", async () => {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    await user.click(showAll());
    await balanceOf(old);
    expect(document.activeElement).toBe(from());
  });

  it("does the same from the empty-state button", async () => {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    fireEvent.change(from(), { target: { value: "2027-01-01" } });
    await screen.findByText("No transactions in the shown dates");
    await user.click(screen.getAllByRole("button", { name: "Show all dates" })[1]);
    await balanceOf(old);
    expect(document.activeElement).toBe(from());
  });
});

describe("empty range while loading", () => {
  it("shows no empty-range text until the rows for the new dates have loaded", async () => {
    let gate: Promise<void> | null = null;
    const ledger = new Proxy(t.repos.ledger, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (prop !== "listSplitsForAccount") return value;
        return async (...args: unknown[]) => {
          if (gate !== null) await gate;
          return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      },
    });
    const user = userEvent.setup();
    render(<RegisterPage repos={{ ...t.repos, ledger }} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    fireEvent.change(from(), { target: { value: "2027-01-01" } });
    await screen.findByText("No transactions in the shown dates");
    let release!: () => void;
    gate = new Promise<void>((resolve) => (release = resolve));
    await user.click(screen.getAllByRole("button", { name: "Show all dates" })[1]);
    await waitFor(() => expect(from().value).toBe(""));
    expect(screen.queryByText("No transactions in the shown dates")).toBeNull();
    expect(screen.queryByText("No transactions")).toBeNull();
    gate = null;
    release();
    await balanceOf(old);
  });
});

describe("changing dates with an unsaved edit", () => {
  async function dirtyEdit() {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    await balanceOf(thisMonth);
    await user.dblClick(
      within(screen.getByTestId(`balance-${thisMonth.id}`).closest("tr")!).getByText("2026-12-05"),
    );
    const memo = await screen.findByLabelText("Edit memo");
    await user.type(memo, " more");
    return user;
  }

  it("asks first, and keeps the edit and the dates on Keep editing", async () => {
    const user = await dirtyEdit();
    await user.click(showAll());
    expect(await screen.findByRole("dialog", { name: "Discard changes?" })).toBeTruthy();
    expect(from().value).toBe("2026-12-01");
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect((screen.getByLabelText("Edit memo") as HTMLInputElement).value).toMatch(/more$/);
    expect(from().value).toBe("2026-12-01");
  });

  it("puts a refused typed date back, and does not ask again on blur", async () => {
    const user = await dirtyEdit();
    fireEvent.change(from(), { target: { value: "2026-12-06" } });
    await user.click(await screen.findByRole("button", { name: "Keep editing" }));
    expect(from().value).toBe("2026-12-01");
    await waitFor(() => expect(document.activeElement).toBe(from()));
    await user.click(screen.getByLabelText("Edit memo"));
    expect(screen.queryByRole("dialog", { name: "Discard changes?" })).toBeNull();
    expect((screen.getByLabelText("Edit memo") as HTMLInputElement).value).toMatch(/more$/);
  });

  it("changes the dates and drops the edit on Discard", async () => {
    const user = await dirtyEdit();
    fireEvent.change(from(), { target: { value: "2026-12-06" } });
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(from().value).toBe("2026-12-06"));
    expect(screen.queryByLabelText("Edit memo")).toBeNull();
  });
});
