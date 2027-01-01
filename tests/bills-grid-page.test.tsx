// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Repositories } from "../src/core";
import { BillsGridPage } from "../src/pages/BillsGridPage";
import { formatCents } from "../src/ui-format";
import { openTestDb, type TestDb } from "./support/test-db";

const FIXTURES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "./fixtures/bill-pay-grid");
const MONTH_NAMES_LONG = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

interface BillPayGridFixture {
  year: number;
  accounts: Array<{ key: string; name: string; kind: "checking" | "credit" | "cash" }>;
  categories: Array<{ key: string; name: string }>;
  payees: Array<{
    key: string;
    name: string;
    default_account: string;
    default_category: string;
  }>;
  payments: Array<{
    payee: string;
    account: string;
    category: string;
    date: string;
    amount_cents: number;
    memo?: string;
  }>;
  expected: {
    placements: Array<{ payee: string; month: number; labels: string[] }>;
    row_totals: Array<{ payee: string; total_cents: number }>;
    month_totals: Array<{ month: number; total_cents: number }>;
    grand_total_cents: number;
  };
}

function loadFixture(name: string): BillPayGridFixture {
  return JSON.parse(readFileSync(resolve(FIXTURES_DIR, name), "utf8")) as BillPayGridFixture;
}

function toCurrency(cents: number): string {
  return formatCents(cents);
}

/** Entry lines render as `<span>MM/DD</span> <Money/>`; match them by combined text. */
function findLines(label: string): HTMLElement[] {
  return screen.queryAllByText((_, element) => {
    return (
      element instanceof HTMLElement &&
      element.classList.contains("grid-cell-line") &&
      element.textContent === label
    );
  });
}

async function seedGridFixture(t: TestDb, fixture: BillPayGridFixture): Promise<void> {
  const accountIds = new Map<string, number>();
  const categoryIds = new Map<string, number>();
  const payeeIds = new Map<string, number>();

  for (const account of fixture.accounts) {
    const inserted = await t.repos.accounts.insert({
      name: account.name,
      kind: account.kind,
    });
    accountIds.set(account.key, inserted.id);
  }

  for (const category of fixture.categories) {
    const inserted = await t.repos.categories.insert({ name: category.name });
    categoryIds.set(category.key, inserted.id);
  }

  for (const payee of fixture.payees) {
    const inserted = await t.repos.payees.insert({
      name: payee.name,
      default_account_id: accountIds.get(payee.default_account) ?? null,
      default_category_id: categoryIds.get(payee.default_category) ?? null,
    });
    payeeIds.set(payee.key, inserted.id);
  }

  for (const payment of fixture.payments) {
    await t.repos.payments.insert({
      payee_id: payeeIds.get(payment.payee)!,
      account_id: accountIds.get(payment.account)!,
      category_id: categoryIds.get(payment.category)!,
      date: payment.date,
      amount_cents: payment.amount_cents,
      memo: payment.memo,
      source: "manual",
    });
  }
}

describe("BillsGridPage", () => {
  let fixtureDb: TestDb | null = null;

  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem("finapp.bills.statusFilter", "[]"); // these tests cover other grid behavior
    // The pre-existing tests exercise payees with no payments, so they run with "Show all payees" on.
    window.localStorage.setItem("finapp.bills.showAll", "true");
    fixtureDb = openTestDb();
  });

  afterEach(() => {
    fixtureDb?.close();
    fixtureDb = null;
    cleanup();
    window.localStorage.clear();
  });

  it("renders payee x month cells with deterministic row and month totals", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    const fixture = loadFixture("goal-03-grid-2026.json");
    await seedGridFixture(fixtureDb, fixture);

    render(<BillsGridPage repos={fixtureDb.repos} initialYear={fixture.year} />);

    await screen.findByRole("heading", { level: 1, name: "Bills Grid" });

    for (const placement of fixture.expected.placements) {
      const openCellButton = await screen.findByRole("button", {
        name: `Open ${placement.payee} ${MONTH_NAMES_LONG[placement.month - 1]} ${fixture.year}`,
      });
      expect(openCellButton).toBeTruthy();

      for (const label of placement.labels) {
        expect(findLines(label).length).toBeGreaterThan(0);
      }
    }

    for (const rowTotal of fixture.expected.row_totals) {
      const row = screen
        .getAllByRole("row")
        .find(
          (candidate) =>
            within(candidate).queryByRole("rowheader", { name: rowTotal.payee }) !== null,
        );
      expect(row).toBeTruthy();
      const cells = within(row as HTMLElement).getAllByRole("cell");
      expect(cells[cells.length - 1].textContent).toBe(toCurrency(rowTotal.total_cents));
    }

    const totalsRow = screen
      .getAllByRole("row")
      .find((row) => within(row).queryByRole("rowheader", { name: "Total" }) !== null);
    expect(totalsRow).toBeTruthy();

    const totalCells = within(totalsRow as HTMLElement).getAllByRole("cell");
    for (const monthTotal of fixture.expected.month_totals) {
      expect(totalCells[monthTotal.month - 1].textContent).toBe(toCurrency(monthTotal.total_cents));
    }
    expect(totalCells[12].textContent).toBe(toCurrency(fixture.expected.grand_total_cents));
  });

  it("adds, edits, and deletes from a cell context and refreshes totals immediately", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");

    const checking = await fixtureDb.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const utilities = await fixtureDb.repos.categories.insert({ name: "Utilities" });
    const power = await fixtureDb.repos.payees.insert({
      name: "Power Co",
      default_account_id: checking.id,
      default_category_id: utilities.id,
    });

    await fixtureDb.repos.payments.insert({
      payee_id: power.id,
      account_id: checking.id,
      category_id: utilities.id,
      date: "2026-01-10",
      amount_cents: 1000,
      memo: "first",
      source: "manual",
    });

    const user = userEvent.setup();
    render(<BillsGridPage repos={fixtureDb.repos} initialYear={2026} />);

    await screen.findByRole("heading", { level: 1, name: "Bills Grid" });

    const janCellButton = await screen.findByRole("button", {
      name: "Open Power Co January 2026",
    });
    await user.click(janCellButton);

    await screen.findByRole("heading", { level: 2, name: "Power Co - January 2026" });

    await user.clear(screen.getByLabelText("Date"));
    await user.type(screen.getByLabelText("Date"), "2026-01-12");
    await user.type(screen.getByLabelText("Amount"), "5.00");
    await user.type(screen.getByLabelText("Memo (optional)"), "second");
    await user.click(screen.getByRole("button", { name: "Add payment" }));

    await screen.findByText("Payment saved.");
    await waitFor(() => expect(findLines("01/12 $5.00")).toHaveLength(2));
    expect(screen.getAllByText("$15.00").length >= 1).toBe(true);

    const firstPaymentRow = screen
      .getAllByRole("listitem")
      .find((item) => item.textContent?.startsWith("01/10 $10.00"));
    expect(firstPaymentRow).toBeTruthy();
    await user.click(within(firstPaymentRow as HTMLElement).getByRole("button", { name: "Edit" }));

    const editAmountField = within(firstPaymentRow as HTMLElement).getByLabelText("Amount");
    await user.clear(editAmountField);
    await user.type(editAmountField, "12.00");
    await user.click(within(firstPaymentRow as HTMLElement).getByRole("button", { name: "Save" }));

    await screen.findByText("Payment updated.");
    await waitFor(() => expect(findLines("01/10 $12.00")).toHaveLength(2));
    expect(screen.getAllByText("$17.00").length >= 1).toBe(true);

    const secondPaymentRow = screen
      .getAllByRole("listitem")
      .find((item) => item.textContent?.startsWith("01/12 $5.00"));
    expect(secondPaymentRow).toBeTruthy();
    await user.click(
      within(secondPaymentRow as HTMLElement).getByRole("button", { name: "Delete" }),
    );
    await user.click(screen.getByRole("button", { name: "Delete payment" }));

    await screen.findByText("Payment deleted.");
    await waitFor(() => {
      expect(findLines("01/12 $5.00")).toHaveLength(0);
    });
    expect(screen.getAllByText("$12.00").length >= 1).toBe(true);
  });

  it("links a second payment recorded into an already-paid recurring month", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    const checking = await fixtureDb.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const utilities = await fixtureDb.repos.categories.insert({ name: "Utilities" });
    const power = await fixtureDb.repos.payees.insert({
      name: "Sample Power Co",
      default_account_id: checking.id,
      default_category_id: utilities.id,
    });
    const bill = await fixtureDb.repos.recurringBills.insert({
      payee_id: power.id,
      frequency: "monthly",
      due_day: 10,
      expected_amount_cents: 1000,
    });
    // January is already paid (an unlinked payment pays its own month), so it is not "to pay".
    await fixtureDb.repos.payments.insert({
      payee_id: power.id,
      account_id: checking.id,
      category_id: utilities.id,
      date: "2026-01-10",
      amount_cents: 1000,
      source: "manual",
    });
    expect(await fixtureDb.repos.recurringBills.listPaymentLinks({ period: "2026-01" })).toEqual(
      [],
    );

    const user = userEvent.setup();
    render(<BillsGridPage repos={fixtureDb.repos} initialYear={2026} />);
    await user.click(
      await screen.findByRole("button", { name: "Open Sample Power Co January 2026" }),
    );
    await screen.findByRole("heading", { level: 2, name: "Sample Power Co - January 2026" });
    await user.clear(screen.getByLabelText("Date"));
    await user.type(screen.getByLabelText("Date"), "2026-01-20");
    await user.type(screen.getByLabelText("Amount"), "7.25");
    await user.click(screen.getByRole("button", { name: "Add payment" }));
    await screen.findByText("Payment saved.");

    await waitFor(async () => {
      const links = await fixtureDb!.repos.recurringBills.listPaymentLinks({ period: "2026-01" });
      expect(links).toHaveLength(1);
      expect(links[0].recurring_bill_id).toBe(bill.id);
    });
  });

  it("links a further payment to the recurring bill it matches, not the payee's first bill (D2)", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    const checking = await fixtureDb.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const utilities = await fixtureDb.repos.categories.insert({ name: "Utilities" });
    const payee = await fixtureDb.repos.payees.insert({
      name: "Sample Two Bills Co",
      default_account_id: checking.id,
      default_category_id: utilities.id,
    });
    const big = await fixtureDb.repos.recurringBills.insert({
      payee_id: payee.id,
      frequency: "monthly",
      due_day: 5,
      expected_amount_cents: 10000,
    });
    const small = await fixtureDb.repos.recurringBills.insert({
      payee_id: payee.id,
      frequency: "monthly",
      due_day: 20,
      expected_amount_cents: 2500,
    });
    for (const [date, cents] of [
      ["2026-01-05", 10000],
      ["2026-01-20", 2500],
    ] as const) {
      await fixtureDb.repos.payments.insert({
        payee_id: payee.id,
        account_id: checking.id,
        category_id: utilities.id,
        date,
        amount_cents: cents,
        source: "manual",
      });
    }

    const user = userEvent.setup();
    render(<BillsGridPage repos={fixtureDb.repos} initialYear={2026} />);
    await user.click(
      await screen.findByRole("button", { name: "Open Sample Two Bills Co January 2026" }),
    );
    await screen.findByRole("heading", { level: 2, name: "Sample Two Bills Co - January 2026" });
    await user.clear(screen.getByLabelText("Date"));
    await user.type(screen.getByLabelText("Date"), "2026-01-21");
    await user.type(screen.getByLabelText("Amount"), "25.00");
    await user.click(screen.getByRole("button", { name: "Add payment" }));
    await screen.findByText("Payment saved.");

    await waitFor(async () => {
      const links = await fixtureDb!.repos.recurringBills.listPaymentLinks({ period: "2026-01" });
      expect(links).toHaveLength(1);
      expect(links[0].recurring_bill_id).toBe(small.id);
      expect(links[0].recurring_bill_id).not.toBe(big.id);
    });
  });

  it("renders 2026 fixture data after switching years from a different initial year", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    const fixture = loadFixture("goal-03-grid-2026.json");
    await seedGridFixture(fixtureDb, fixture);
    const anchorPlacement = fixture.expected.placements[0];

    const user = userEvent.setup();
    render(<BillsGridPage repos={fixtureDb.repos} initialYear={2031} />);

    await screen.findByRole("heading", { level: 1, name: "Bills Grid" });
    await screen.findByRole("button", {
      name: "Open Power Co January 2031",
    });
    expect(findLines(anchorPlacement.labels[0])).toHaveLength(0);

    const previousYearButton = screen.getByRole("button", { name: "Previous year" });
    for (let index = 0; index < 2031 - fixture.year; index += 1) {
      await user.click(previousYearButton);
    }

    await waitFor(() => expect(findLines(anchorPlacement.labels[0]).length).toBeGreaterThan(0));
    expect(
      screen.getByRole("button", {
        name: `Open ${anchorPlacement.payee} ${MONTH_NAMES_LONG[anchorPlacement.month - 1]} ${fixture.year}`,
      }),
    ).toBeTruthy();
  });

  it("shows a loading state, the scrollable grid container and a sticky-header table", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await fixtureDb.repos.payees.insert({ name: "Power Co" });

    const { container } = render(<BillsGridPage repos={fixtureDb.repos} initialYear={2026} />);
    expect(screen.getByText("Loading bills grid…")).toBeTruthy();

    const table = await screen.findByRole("table", { name: "Bills grid 2026" });
    expect(container.querySelector(".bills-grid-scroll")?.contains(table)).toBe(true);
    expect(within(table).getAllByRole("columnheader")).toHaveLength(14);
    expect(within(table).getByRole("rowheader", { name: "Power Co" })).toBeTruthy();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("shows an empty state when there are no payees", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    render(<BillsGridPage repos={fixtureDb.repos} initialYear={2026} />);

    await screen.findByText("No payees found.");
    expect(screen.getByText("Add payees to start tracking payments.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows a load error as an alert", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    const failing: Repositories = {
      ...fixtureDb.repos,
      payments: {
        ...fixtureDb.repos.payments,
        list: async () => {
          throw new Error("grid load failed");
        },
      },
    };
    const user = userEvent.setup();
    render(<BillsGridPage repos={failing} initialYear={2026} />);

    expect((await screen.findByRole("alert")).textContent).toContain("grid load failed");
    expect(screen.queryByRole("table")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect((await screen.findByRole("alert")).textContent).toContain("grid load failed");
  });

  it("changes the year from the input and the next-year button", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await fixtureDb.repos.payees.insert({ name: "Power Co" });
    const user = userEvent.setup();
    render(<BillsGridPage repos={fixtureDb.repos} initialYear={2026} />);

    await screen.findByRole("button", { name: "Open Power Co January 2026" });
    await user.click(screen.getByRole("button", { name: "Next year" }));
    await screen.findByRole("button", { name: "Open Power Co January 2027" });
    expect((screen.getByLabelText("Grid year") as HTMLInputElement).value).toBe("2027");
  });

  it("validates the add form and requires a payee default account", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await fixtureDb.repos.payees.insert({ name: "No Default Co" });
    const user = userEvent.setup();
    render(<BillsGridPage repos={fixtureDb.repos} initialYear={2026} />);

    await user.click(await screen.findByRole("button", { name: "Open No Default Co March 2026" }));
    expect(screen.getByText("No payments in this cell yet. Add one below.")).toBeTruthy();
    expect((screen.getByLabelText("Date") as HTMLInputElement).value).toBe("2026-03-01");

    await user.click(screen.getByRole("button", { name: "Add payment" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Enter amount as currency (for example: 45.67).",
    );

    await user.type(screen.getByLabelText("Amount"), "1,234.50");
    await user.click(screen.getByRole("button", { name: "Add payment" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Set a default account for this payee before adding from a grid cell",
      );
    });
    // The error sits beside the form, says where to set it, and offers no page-level Retry.
    const form = screen.getByRole("heading", { name: "Add payment" }).closest("form")!;
    expect(within(form).getByRole("alert").textContent).toContain("Entities");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(
      await fixtureDb.repos.payments.list({ from: "2026-01-01", to: "2026-12-31" }),
    ).toHaveLength(0);
  });

  it("cancels an inline edit and a delete confirmation without changing data", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    const checking = await fixtureDb.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const power = await fixtureDb.repos.payees.insert({
      name: "Power Co",
      default_account_id: checking.id,
    });
    await fixtureDb.repos.payments.insert({
      payee_id: power.id,
      account_id: checking.id,
      date: "2026-01-10",
      amount_cents: 123456,
      source: "manual",
    });
    const user = userEvent.setup();
    render(<BillsGridPage repos={fixtureDb.repos} initialYear={2026} />);

    await user.click(await screen.findByRole("button", { name: "Open Power Co January 2026" }));
    const cellButton = screen.getByRole("button", { name: "Open Power Co January 2026" });
    expect(cellButton.getAttribute("aria-pressed")).toBe("true");
    expect(findLines("01/10 $1,234.56")).toHaveLength(2);

    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect((screen.getAllByLabelText("Amount")[0] as HTMLInputElement).value).toBe("1234.56");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Edit" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      await fixtureDb.repos.payments.list({ from: "2026-01-01", to: "2026-12-31" }),
    ).toHaveLength(1);
  });

  async function seedHiddenPayee(db: TestDb) {
    const checking = await db.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const power = await db.repos.payees.insert({
      name: "Power Co",
      default_account_id: checking.id,
    });
    await db.repos.payees.insert({ name: "Idle Co", default_account_id: checking.id });
    await db.repos.payments.insert({
      payee_id: power.id,
      account_id: checking.id,
      date: "2026-01-10",
      amount_cents: 5000,
      source: "manual",
    });
  }

  describe("Show all payees toggle", () => {
    beforeEach(() => {
      window.localStorage.removeItem("finapp.bills.showAll");
    });

    it("hides payees without payments by default and shows them when toggled", async () => {
      if (!fixtureDb) throw new Error("fixture db not available");
      await seedHiddenPayee(fixtureDb);
      const user = userEvent.setup();
      render(<BillsGridPage repos={fixtureDb.repos} initialYear={2026} />);

      await screen.findByRole("button", { name: "Open Power Co January 2026" });
      expect(screen.queryByRole("rowheader", { name: "Idle Co" })).toBeNull();
      const toggle = screen.getByRole("checkbox", { name: "Show all payees" }) as HTMLInputElement;
      expect(toggle.checked).toBe(false);

      await user.click(toggle);
      await screen.findByRole("rowheader", { name: "Idle Co" });
      expect(window.localStorage.getItem("finapp.bills.showAll")).toBe("true");

      await user.click(screen.getByRole("button", { name: "Open Idle Co March 2026" }));
      await user.type(screen.getByLabelText("Amount"), "12.34");
      await user.click(screen.getByRole("button", { name: "Add payment" }));
      await screen.findByText("Payment saved.");
    });

    it("remembers the toggle across remounts and explains an empty year", async () => {
      if (!fixtureDb) throw new Error("fixture db not available");
      await seedHiddenPayee(fixtureDb);
      window.localStorage.setItem("finapp.bills.showAll", "true");
      const first = render(<BillsGridPage repos={fixtureDb.repos} initialYear={2026} />);
      await screen.findByRole("rowheader", { name: "Idle Co" });
      expect(
        (screen.getByRole("checkbox", { name: "Show all payees" }) as HTMLInputElement).checked,
      ).toBe(true);
      first.unmount();

      window.localStorage.setItem("finapp.bills.showAll", "false");
      render(<BillsGridPage repos={fixtureDb.repos} initialYear={2030} />);
      await screen.findByText("No payments in 2030.");
      expect(screen.getByText(/Show all payees/, { selector: "p" })).toBeTruthy();
    });
  });
});
