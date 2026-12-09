// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("echarts", () => ({
  init: vi.fn(() => ({
    setOption: vi.fn(),
    dispose: vi.fn(),
    resize: vi.fn(),
    getDataURL: vi.fn(() => "data:image/png;base64,AA=="),
  })),
}));

import { AccountsPage } from "../src/pages/AccountsPage";
import { ReportsPage } from "../src/pages/ReportsPage";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
const AS_OF = new Date(2026, 7, 16);

/**
 * Real-book-shaped fixture: Checking (bank) and Old Bank (bank, archived) and
 * Wallet (cash) and Visa (credit card). Payments in 2026:
 *   Checking/Groceries 1000, Checking/Utilities 2000, Wallet/Groceries 300,
 *   Old Bank/Utilities 4000 (archived account), Visa/Groceries 5000.
 */
const ids: Record<string, number> = {};

beforeEach(async () => {
  t = openTestDb();
  const { repos } = t;
  for (const [name, kind] of [
    ["Checking", "checking"],
    ["Wallet", "cash"],
    ["Old Bank", "checking"],
    ["Visa", "credit"],
  ] as const) {
    ids[name] = (await repos.accounts.insert({ name, kind })).id;
  }
  const groceries = (await repos.categories.insert({ name: "Groceries" })).id;
  const utilities = (await repos.categories.insert({ name: "Utilities" })).id;
  const payee = (await repos.payees.insert({ name: "Alpha" })).id;
  const pay = (account: string, category: number, cents: number, date: string) =>
    repos.payments.insert({
      payee_id: payee,
      account_id: ids[account],
      category_id: category,
      date,
      amount_cents: cents,
      source: "manual",
    });
  await pay("Checking", groceries, 1000, "2026-01-10");
  await pay("Checking", utilities, 2000, "2026-01-11");
  await pay("Wallet", groceries, 300, "2026-01-12");
  await pay("Old Bank", utilities, 4000, "2026-01-13");
  await pay("Visa", groceries, 5000, "2026-01-14");
  await repos.accounts.archive(ids["Old Bank"]);
});

afterEach(() => {
  cleanup();
  t.close();
});

function renderAccounts() {
  return render(<AccountsPage repos={t.repos} onOpenRegister={vi.fn()} />);
}

function renderReports() {
  return render(<ReportsPage repos={t.repos} asOfDate={AS_OF} initialYear={2026} />);
}

function visibleAccountIds(): string[] {
  return within(screen.getByRole("treegrid"))
    .getAllByRole("row")
    .filter((row) => row.hasAttribute("data-account-id"))
    .filter((row) => !row.classList.contains("accounts-row--context"))
    .map((row) => row.getAttribute("data-account-id") ?? "");
}

async function waitForRows(): Promise<void> {
  await screen.findByRole("button", { name: "Checking" });
}

async function createMyBanks(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByLabelText("Asset"));
  await user.click(screen.getByLabelText("Bank"));
  await user.click(screen.getByRole("button", { name: "Save as new view" }));
  const form = screen.getByRole("form", { name: "Save view form" });
  await user.type(within(form).getByLabelText("View name"), "My banks");
  await user.click(within(form).getByRole("button", { name: "Save" }));
}

describe("account views end to end on a shared migrated book", () => {
  it("saves a view, restores it after remount, scopes Reports, then delete falls back to All accounts", async () => {
    const user = userEvent.setup();

    // 1. Accounts page: all rows, then filter Asset + Bank and save as "My banks".
    const first = renderAccounts();
    await waitForRows();
    expect(visibleAccountIds()).toContain(String(ids["Visa"]));
    await createMyBanks(user);

    const select = screen.getByLabelText("Account view") as HTMLSelectElement;
    await waitFor(() => expect(select.selectedOptions[0]?.textContent).toBe("My banks"));
    // Bank subtype only: Checking shown, Wallet (cash) and Visa (liability) hidden; archived Old Bank hidden.
    const rowsBefore = visibleAccountIds();
    expect(rowsBefore).toContain(String(ids["Checking"]));
    expect(rowsBefore).not.toContain(String(ids["Wallet"]));
    expect(rowsBefore).not.toContain(String(ids["Visa"]));
    expect(rowsBefore).not.toContain(String(ids["Old Bank"]));

    // Persisted in the book itself.
    const stored = await t.repos.accountViews.list();
    expect(stored.map((v) => v.name)).toEqual(["My banks"]);
    expect(stored[0].criteria.types).toEqual(["ASSET"]);
    expect(stored[0].criteria.subtypes).toEqual(["bank"]);

    // 2. Unmount + remount: the last view is restored and the same rows show.
    first.unmount();
    renderAccounts();
    await waitForRows();
    const restored = screen.getByLabelText("Account view") as HTMLSelectElement;
    await waitFor(() => expect(restored.selectedOptions[0]?.textContent).toBe("My banks"));
    expect(visibleAccountIds()).toEqual(rowsBefore);
    expect(screen.queryByLabelText("View modified")).toBeNull();
    cleanup();

    // 3. Reports page lists "My banks"; selecting it scopes to bank-funded payments
    //    (Checking + archived Old Bank; Wallet cash and Visa excluded).
    renderReports();
    const reportView = await screen.findByLabelText("Account view");
    await within(reportView).findByRole("option", { name: "My banks" });
    expect((reportView as HTMLSelectElement).value).toBe("preset:all"); // not persisted
    // Unscoped baseline: Groceries 1000+300+5000, Utilities 2000+4000.
    await waitFor(() =>
      expect(categoryTotals()).toEqual({ Groceries: "$63.00", Utilities: "$60.00" }),
    );
    await user.selectOptions(reportView, "My banks");
    await waitFor(() =>
      expect(categoryTotals()).toEqual({ Groceries: "$10.00", Utilities: "$60.00" }),
    );
    cleanup();

    // 4. Delete "My banks" on the Accounts page, remount -> All accounts.
    renderAccounts();
    await waitForRows();
    const again = screen.getByLabelText("Account view") as HTMLSelectElement;
    await waitFor(() => expect(again.selectedOptions[0]?.textContent).toBe("My banks"));
    await user.click(screen.getByRole("button", { name: "Delete view" }));
    expect(screen.getByText("Delete view My banks?")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(again.selectedOptions[0]?.textContent).toBe("All accounts"));
    expect(await t.repos.accountViews.list()).toEqual([]);
    cleanup();

    renderAccounts();
    await waitForRows();
    const final = screen.getByLabelText("Account view") as HTMLSelectElement;
    await waitFor(() => expect(final.selectedOptions[0]?.textContent).toBe("All accounts"));
    expect(visibleAccountIds()).toContain(String(ids["Visa"]));
    expect(visibleAccountIds()).toContain(String(ids["Wallet"]));
  });

  it("a saved view whose criteria restrict nothing leaves the report unscoped", async () => {
    const user = userEvent.setup();
    renderAccounts();
    await waitForRows();
    // Income-only view: restricts neither funding accounts nor categories.
    await user.click(screen.getByLabelText("Income"));
    await user.click(screen.getByRole("button", { name: "Save as new view" }));
    const form = screen.getByRole("form", { name: "Save view form" });
    await user.type(within(form).getByLabelText("View name"), "Money in");
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(t.repos.accountViews.list()).resolves.toHaveLength(1));
    cleanup();

    renderReports();
    const reportView = await screen.findByLabelText("Account view");
    await within(reportView).findByRole("option", { name: "Money in" });
    await user.selectOptions(reportView, "Money in");
    await screen.findByRole("status");
    expect(categoryTotals()).toEqual({ Groceries: "$63.00", Utilities: "$60.00" });
  });
});

/** Category report rows as { label: formatted total }. */
function categoryTotals(): Record<string, string> {
  const rows = Array.from(document.querySelectorAll("table.reports-table tbody tr"));
  return Object.fromEntries(
    rows.map((row) => {
      const cells = row.querySelectorAll("td");
      return [cells[0].textContent ?? "", cells[1].textContent ?? ""];
    }),
  );
}
