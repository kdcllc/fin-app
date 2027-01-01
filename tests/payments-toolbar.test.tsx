// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Payment, Repositories } from "../src/core";
import { PaymentsPage } from "../src/pages/PaymentsPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let repos: Repositories;
let listSpy: ReturnType<typeof vi.fn>;

function table() {
  return within(screen.getByRole("table", { name: "Payments" }));
}

function bodyRowTexts(): string[] {
  return table()
    .getAllByRole("row")
    .slice(1)
    .map((row) => row.textContent ?? "");
}

async function seed() {
  const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
  const card = await t.repos.accounts.insert({ name: "Rewards Card", kind: "credit" });
  const utilities = await t.repos.categories.insert({ name: "Utilities" });
  const groceries = await t.repos.categories.insert({ name: "Groceries" });
  const power = await t.repos.payees.insert({ name: "Power Co" });
  const grocer = await t.repos.payees.insert({ name: "Grocer" });
  const add = (
    payee: number,
    account: number,
    category: number,
    date: string,
    amount_cents: number,
    memo: string,
  ) =>
    t.repos.payments.insert({
      payee_id: payee,
      account_id: account,
      category_id: category,
      date,
      amount_cents,
      memo,
      source: "manual",
    });
  const power1 = await add(power.id, checking.id, utilities.id, "2026-12-03", 9000, "electric");
  const grocer1 = await add(grocer.id, card.id, groceries.id, "2026-12-08", 2500, "weekly food");
  const grocer2 = await add(grocer.id, checking.id, groceries.id, "2026-12-20", 15000, "party");
  const nov = await add(power.id, checking.id, utilities.id, "2026-11-15", 7000, "november bill");
  return { checking, card, utilities, groceries, power, grocer, power1, grocer1, grocer2, nov };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 10, 12, 0, 0));
  t = openTestDb();
  listSpy = vi.fn(t.repos.payments.list.bind(t.repos.payments));
  repos = { ...t.repos, payments: { ...t.repos.payments, list: listSpy } } as Repositories;
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

describe("Payments closed filters", () => {
  // Fails if closed accounts or categories stay in the filters, or their payments vanish.
  it("leaves closed ones out of the filters until the switch is on, keeps a selected one", async () => {
    const seeded = await seed();
    await t.repos.accounts.archive(seeded.card.id);
    await t.repos.categories.archive(seeded.groceries.id);
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    await table().findByText("weekly food");
    const account = screen.getByLabelText("Account filter") as HTMLSelectElement;
    const category = screen.getByLabelText("Category filter") as HTMLSelectElement;
    expect(within(account).queryByRole("option", { name: /Rewards Card/ })).toBeNull();
    expect(within(category).queryByRole("option", { name: /Groceries/ })).toBeNull();

    const toggle = screen.getByRole("checkbox", { name: "Show closed accounts" });
    expect((toggle as HTMLInputElement).checked).toBe(false);
    await user.click(toggle);
    expect(within(account).getByRole("option", { name: "Rewards Card (closed)" })).toBeTruthy();
    expect(within(category).getByRole("option", { name: "Groceries (closed)" })).toBeTruthy();
    await user.selectOptions(account, String(seeded.card.id));
    await user.click(toggle);
    expect(within(account).getByRole("option", { name: "Rewards Card (closed)" })).toBeTruthy();
    expect(account.value).toBe(String(seeded.card.id));
    expect(table().getByText("weekly food")).toBeTruthy();
  });
});

describe("Payments period", () => {
  it("opens on the current month, steps months, and supports a custom range", async () => {
    await seed();
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);

    await table().findByText("electric");
    expect(listSpy).toHaveBeenCalledWith({ from: "2026-12-01", to: "2026-12-31" });
    expect(screen.getByText("December 2026")).toBeTruthy();
    expect(table().queryByText("november bill")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Previous month" }));
    await table().findByText("november bill");
    expect(listSpy).toHaveBeenLastCalledWith({ from: "2026-11-01", to: "2026-11-30" });
    expect(table().queryByText("electric")).toBeNull();

    await user.click(screen.getByRole("button", { name: "This month" }));
    await table().findByText("electric");
    await user.click(screen.getByRole("button", { name: "Next month" }));
    await screen.findByText("January 2027");
    await screen.findByText("No payments in January 2027.");

    await user.click(screen.getByRole("button", { name: "This month" }));
    await user.click(screen.getByRole("button", { name: "Custom range" }));
    const from = screen.getByLabelText("From");
    await user.clear(from);
    await user.type(from, "2026-11-01");
    await waitFor(() =>
      expect(listSpy).toHaveBeenLastCalledWith({ from: "2026-11-01", to: "2026-12-31" }),
    );
    await table().findByText("november bill");
    expect(table().getByText("electric")).toBeTruthy();
  });

  it("shows an inline error and does not query when from is after to", async () => {
    await seed();
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    await table().findByText("electric");

    await user.click(screen.getByRole("button", { name: "Custom range" }));
    await waitFor(() => expect(listSpy).toHaveBeenCalled());
    const callsBefore = listSpy.mock.calls.length;
    const from = screen.getByLabelText("From");
    await user.clear(from);
    await user.type(from, "2027-02-01");

    await screen.findByText("From date must not be after To date.");
    expect(listSpy.mock.calls.length).toBe(callsBefore);

    await user.clear(screen.getByLabelText("To"));
    await screen.findByText("Enter both dates.");
    expect(screen.queryByText("From date must not be after To date.")).toBeNull();
    expect(listSpy.mock.calls.length).toBe(callsBefore);
  });
});

describe("Payments invalid range", () => {
  it("leaves the loading state and hides stale rows when the range becomes invalid mid-load", async () => {
    await seed();
    const user = userEvent.setup();
    const never = vi.fn((filter: { from: string; to: string }) =>
      filter.from === "2026-12-01"
        ? t.repos.payments.list(filter)
        : new Promise<Payment[]>(() => {}),
    );
    const slow = { ...t.repos, payments: { ...t.repos.payments, list: never } } as Repositories;
    render(<PaymentsPage repos={slow} />);
    await table().findByText("electric");

    await user.click(screen.getByRole("button", { name: "Custom range" }));
    const from = screen.getByLabelText("From");
    await user.clear(from); // empty from: invalid
    await user.type(from, "2026-11-01"); // valid again: a load starts and never resolves
    await screen.findByText("Refreshing payments…");
    await user.clear(from); // invalid while the load is in flight
    await screen.findByText("Enter both dates.");

    await waitFor(() => expect(screen.queryByText("Refreshing payments…")).toBeNull());
    expect(screen.queryByRole("table", { name: "Payments" })).toBeNull();
    expect(screen.queryByText("electric")).toBeNull();
    expect(document.querySelector(".payments-summary")).toBeNull();
    expect(screen.queryByText(/No payments in/)).toBeNull();
  });

  it("does not offer Retry beside the invalid-range message after an earlier load failure (UXP-B41)", async () => {
    await seed();
    const user = userEvent.setup();
    let failing = false;
    const flaky = {
      ...t.repos,
      payments: {
        ...t.repos.payments,
        list: (filter: { from: string; to: string }) =>
          failing
            ? Promise.reject(new Error("payments unavailable"))
            : t.repos.payments.list(filter),
      },
    } as Repositories;
    render(<PaymentsPage repos={flaky} />);
    await table().findByText("electric");

    await user.click(screen.getByRole("button", { name: "Custom range" }));
    const from = screen.getByLabelText("From");
    failing = true;
    await user.clear(from);
    await user.type(from, "2026-11-01"); // valid again: this load fails
    await screen.findByRole("button", { name: "Retry" });
    await user.clear(from); // invalid now
    await screen.findByText("Enter both dates.");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("gives the toolbar text inputs a name, autocomplete off and an ellipsis placeholder", async () => {
    await seed();
    render(<PaymentsPage repos={repos} />);
    await table().findByText("electric");
    const search = screen.getByRole("searchbox", { name: "Search payments" }) as HTMLInputElement;
    expect(search.placeholder).toBe("Payee, memo or check #…");
    for (const el of [
      search,
      screen.getByLabelText("Min amount") as HTMLInputElement,
      screen.getByLabelText("Max amount") as HTMLInputElement,
    ]) {
      expect(el.name).not.toBe("");
      expect(el.getAttribute("autocomplete")).toBe("off");
    }
  });
});

describe("Payments load race", () => {
  it("shows the latest requested month when an older response resolves last", async () => {
    await seed();
    const user = userEvent.setup();
    const pending = new Map<string, (rows: Payment[]) => void>();
    const raced = vi.fn((filter: { from: string; to: string }) => {
      if (filter.from === "2026-12-01" || filter.from === "2027-01-01") {
        return t.repos.payments.list(filter);
      }
      return new Promise<Payment[]>((resolve) => {
        pending.set(filter.from, (rows) => resolve(rows));
      });
    });
    const racing = { ...t.repos, payments: { ...t.repos.payments, list: raced } } as Repositories;
    render(<PaymentsPage repos={racing} />);
    await table().findByText("electric");

    await user.click(screen.getByRole("button", { name: "Previous month" })); // November
    await user.click(screen.getByRole("button", { name: "Previous month" })); // October
    await waitFor(() => expect(pending.size).toBe(2));

    const all = await t.repos.payments.list({ from: "2026-01-01", to: "2026-12-31" });
    pending.get("2026-10-01")!([]);
    await screen.findByText("No payments in October 2026.");
    // The older (November) response arrives last and must be ignored.
    pending.get("2026-11-01")!(all.filter((p) => p.date.startsWith("2026-11")));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText("October 2026")).toBeTruthy();
    expect(table().queryByText("november bill")).toBeNull();
    expect(screen.getByText("No payments in October 2026.")).toBeTruthy();
  });
});

describe("Payments filters", () => {
  it("narrows by search, account, category, status and amount, and clears", async () => {
    const s = await seed();
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    await table().findByText("electric");
    expect(bodyRowTexts()).toHaveLength(3);
    expect(screen.getByText(/3 payments/)).toBeTruthy();

    await user.type(screen.getByRole("searchbox", { name: "Search payments" }), "GROC");
    await waitFor(() => expect(bodyRowTexts()).toHaveLength(2));
    expect(screen.getByText(/2 payments/)).toBeTruthy();
    await user.clear(screen.getByRole("searchbox", { name: "Search payments" }));
    await user.type(screen.getByRole("searchbox", { name: "Search payments" }), "electric");
    await waitFor(() => expect(bodyRowTexts()).toHaveLength(1));
    await user.click(screen.getAllByRole("button", { name: "Clear filters" })[0]);
    await waitFor(() => expect(bodyRowTexts()).toHaveLength(3));

    // Only accounts/categories occurring in the period are offered.
    const account = screen.getByLabelText("Account filter") as HTMLSelectElement;
    expect(Array.from(account.options).map((o) => o.text)).toEqual([
      "All",
      "Checking",
      "Rewards Card",
    ]);
    await user.selectOptions(account, String(s.card.id));
    await waitFor(() => expect(bodyRowTexts()).toHaveLength(1));
    await user.selectOptions(account, "");

    await user.selectOptions(screen.getByLabelText("Category filter"), String(s.utilities.id));
    await waitFor(() => expect(bodyRowTexts()).toHaveLength(1));
    await user.selectOptions(screen.getByLabelText("Category filter"), "");

    await user.selectOptions(screen.getByLabelText("Status filter"), "y");
    await screen.findByText("No payments match these filters.");
    await user.selectOptions(screen.getByLabelText("Status filter"), "");

    await user.type(screen.getByLabelText("Min amount"), "$100");
    await waitFor(() => expect(bodyRowTexts()).toHaveLength(1));
    expect(screen.getByText(/1 payment ·/)).toBeTruthy();
    await user.type(screen.getByLabelText("Max amount"), "abc");
    await screen.findByText("Enter an amount such as 45.67.");
    expect(bodyRowTexts()).toHaveLength(1); // the invalid bound is ignored

    await user.click(screen.getAllByRole("button", { name: "Clear filters" })[0]);
    await waitFor(() => expect(bodyRowTexts()).toHaveLength(3));
    expect((screen.getByLabelText("Min amount") as HTMLInputElement).value).toBe("");
  });

  it("sums the filtered total in integer cents", async () => {
    await seed();
    render(<PaymentsPage repos={repos} />);
    await table().findByText("electric");
    const summary = document.querySelector(".payments-summary") as HTMLElement;
    expect(summary.textContent).toBe("3 payments · $265.00");
  });
});

describe("Payments sorting", () => {
  it("defaults to newest first and toggles each header with aria-sort", async () => {
    await seed();
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    await table().findByText("electric");

    const header = (name: string) =>
      screen.getByRole("columnheader", { name: new RegExp(`^${name}`) });
    expect(header("Date").getAttribute("aria-sort")).toBe("descending");
    expect(bodyRowTexts()[0]).toContain("party");

    await user.click(within(header("Date")).getByRole("button"));
    expect(header("Date").getAttribute("aria-sort")).toBe("ascending");
    expect(bodyRowTexts()[0]).toContain("electric");
    await user.click(within(header("Date")).getByRole("button"));
    expect(header("Date").getAttribute("aria-sort")).toBe("descending");

    const first = async (col: string) => {
      await user.click(within(header(col)).getByRole("button"));
      return bodyRowTexts()[0];
    };
    expect(await first("Amount")).toContain("$25.00");
    expect(header("Amount").getAttribute("aria-sort")).toBe("ascending");
    expect(header("Date").getAttribute("aria-sort")).toBe("none");
    await user.click(within(header("Amount")).getByRole("button"));
    expect(bodyRowTexts()[0]).toContain("$150.00");
    await user.click(within(header("Amount")).getByRole("button"));
    expect(header("Amount").getAttribute("aria-sort")).toBe("ascending");

    expect(await first("Payee")).toContain("Grocer");
    expect(header("Payee").getAttribute("aria-sort")).toBe("ascending");
    expect(await first("Account")).toContain("Checking");
    expect(header("Account").getAttribute("aria-sort")).toBe("ascending");
    expect(await first("Category")).toContain("Groceries");
    expect(header("Category").getAttribute("aria-sort")).toBe("ascending");
  });
});

describe("Reconciled payments", () => {
  it("locks amount/date/account and delete, but saves a category change", async () => {
    const s = await seed();
    await t.db.execute(
      `UPDATE splits SET reconcile_state = 'y'
       WHERE transaction_id = ? AND account_id IN
         (SELECT id FROM accounts WHERE type IN ('ASSET', 'LIABILITY'))`,
      [s.power1.id],
    );
    expect((await t.repos.payments.get(s.power1.id))?.reconcile_state).toBe("y");

    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    const row = (await table().findByText("electric")).closest("tr") as HTMLElement;
    expect(within(row).getByText("Reconciled")).toBeTruthy();
    const del = within(row).getByRole("button", { name: "Delete" }) as HTMLButtonElement;
    // Focusable (aria-disabled, not natively disabled), with its reason read alongside.
    expect(del.disabled).toBe(false);
    expect(del.getAttribute("aria-disabled")).toBe("true");
    const reasonId = del.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(reasonId)?.textContent).toContain(
      "Reconciled payments cannot be deleted",
    );
    del.focus();
    expect(document.activeElement).toBe(del);
    await user.click(del);
    expect(screen.queryByRole("dialog", { name: /Delete/ })).toBeNull();

    await user.click(within(row).getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
    await within(dialog).findByText(/Reconciled — only the category, payee, memo/);
    expect((within(dialog).getByLabelText("Withdrawal") as HTMLInputElement).disabled).toBe(true);
    expect((within(dialog).getByLabelText("Date") as HTMLInputElement).disabled).toBe(true);
    expect((within(dialog).getByLabelText("Account") as HTMLSelectElement).disabled).toBe(true);

    await user.selectOptions(within(dialog).getByLabelText("Category"), "Groceries");
    await user.click(within(dialog).getByRole("button", { name: "Save transaction" }));
    await screen.findByText("Payment updated.");

    const saved = await t.repos.payments.get(s.power1.id);
    expect(saved).toMatchObject({
      category_id: s.groceries.id,
      amount_cents: 9000,
      date: "2026-12-03",
      account_id: s.checking.id,
      reconcile_state: "y",
    });
  });

  it("saves a payee and memo change on a reconciled payment without touching the account", async () => {
    const s = await seed();
    await t.db.execute(
      `UPDATE splits SET reconcile_state = 'y'
       WHERE transaction_id = ? AND account_id IN
         (SELECT id FROM accounts WHERE type IN ('ASSET', 'LIABILITY'))`,
      [s.power1.id],
    );
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    const row = (await table().findByText("electric")).closest("tr") as HTMLElement;
    await user.click(within(row).getByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit transaction" });
    await within(dialog).findByText(/Reconciled — only the category, payee, memo/);

    await user.clear(within(dialog).getByLabelText("Payee"));
    await user.type(within(dialog).getByLabelText("Payee"), "Grocer");
    const memo = within(dialog).getByLabelText("Memo");
    await user.clear(memo);
    await user.type(memo, "new memo");
    await user.click(within(dialog).getByRole("button", { name: "Save transaction" }));
    await screen.findByText("Payment updated.");

    const saved = await t.repos.payments.get(s.power1.id);
    expect(saved).toMatchObject({
      payee_id: s.grocer.id,
      memo: "new memo",
      account_id: s.checking.id,
      amount_cents: 9000,
      reconcile_state: "y",
    });
  });
});
