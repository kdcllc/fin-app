// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createFakeLibrary, type FakeLibrary } from "./fixtures/bills/fake-library";
import { openTestDb, type TestDb } from "./support/test-db";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

import { formatLocalIsoDate, getRecurringDashboardMonth } from "../src/core";
import { BillsGridPage } from "../src/pages/BillsGridPage";
import { PaymentsPage } from "../src/pages/PaymentsPage";
import { daysBetween, dueText } from "../src/pages/bills/bill-ui-helpers";
import { getDefaultAsOfDate } from "../src/core/recurring-dashboard";

// Invented values only.
const THIS_YEAR = new Date().getFullYear();
const LAST_YEAR = THIS_YEAR - 1;

function inDays(days: number): string {
  const now = new Date();
  return formatLocalIsoDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days));
}

async function seedBills(t: TestDb) {
  const late = await t.repos.payees.insert({ name: "Sample Water Co" });
  const soon = await t.repos.payees.insert({ name: "Sample Phone Co" });
  const lateBill = await t.repos.bills.createBill(late.id, `${LAST_YEAR}-11`);
  await t.repos.bills.updateFields(lateBill.id, {
    amount_due_cents: 4210,
    due_date: `${LAST_YEAR}-11-20`,
    reviewed: true,
  });
  const due = inDays(3);
  const soonBill = await t.repos.bills.createBill(soon.id, due.slice(0, 7));
  await t.repos.bills.updateFields(soonBill.id, {
    amount_due_cents: 1999,
    due_date: due,
    reviewed: true,
  });
  return { lateBill, soonBill };
}

describe("due text", () => {
  it("counts whole days across months and years", () => {
    expect(daysBetween("2025-12-30", "2026-01-02")).toBe(3);
    expect(daysBetween("2026-03-10", "2026-03-01")).toBe(-9);
  });

  it("says late, today, tomorrow or in N days", () => {
    expect(dueText({ due_date: "2026-03-01" }, "2026-03-02")).toBe("1 day late");
    expect(dueText({ due_date: "2026-03-01" }, "2026-03-11")).toBe("10 days late");
    expect(dueText({ due_date: "2026-03-11" }, "2026-03-11")).toBe("Due today");
    expect(dueText({ due_date: "2026-03-12" }, "2026-03-11")).toBe("Due tomorrow");
    expect(dueText({ due_date: "2026-03-16" }, "2026-03-11")).toBe("Due in 5 days");
  });
});

describe("Bills to pay", () => {
  let t: TestDb;
  let lib: FakeLibrary;

  beforeEach(() => {
    window.localStorage.setItem("finapp.bills.showAll", "true");
    t = openTestDb();
    lib = createFakeLibrary();
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd, args) => lib.handle(cmd, args));
  });

  afterEach(() => {
    cleanup();
    t.close();
    window.localStorage.clear();
  });

  it("lists last year's overdue bill and a bill due soon above the Bills Grid", async () => {
    await seedBills(t);
    render(<BillsGridPage repos={t.repos} initialYear={THIS_YEAR} />);

    const panel = await screen.findByRole("region", { name: "Bills to pay" });
    expect(panel.textContent).toContain("1 overdue");
    expect(panel.textContent).toContain("1 due in the next 14 days");
    const rows = within(panel).getAllByRole("listitem");
    expect(rows[0].textContent).toContain("Sample Water Co");
    expect(rows[0].textContent).toMatch(/\d+ days late/);
    expect(rows[0].textContent).toContain("$42.10");
    expect(rows[1].textContent).toContain("Sample Phone Co");
    expect(rows[1].textContent).toContain("Due in 3 days");
  });

  it("opens the overdue bill from another year: the grid switches year and shows its dialog", async () => {
    await seedBills(t);
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={THIS_YEAR} />);

    await user.click(
      await screen.findByRole("button", { name: `Open bill: Sample Water Co Nov ${LAST_YEAR}` }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Sample Water Co");
    await waitFor(() =>
      expect((screen.getByLabelText("Grid year") as HTMLInputElement).value).toBe(
        String(LAST_YEAR),
      ),
    );
    // The overdue cell stands out in the grid.
    await waitFor(() => expect(document.querySelector(".bills-grid-cell--overdue")).not.toBeNull());
  });

  it("opens a bill passed in page params", async () => {
    const { lateBill } = await seedBills(t);
    const payeeId = lateBill.payee_id;
    render(
      <BillsGridPage
        repos={t.repos}
        initialYear={THIS_YEAR}
        params={{ openBill: { billId: lateBill.id, payeeId, period: `${LAST_YEAR}-11` } }}
      />,
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Sample Water Co");
    expect((screen.getByLabelText("Grid year") as HTMLInputElement).value).toBe(String(LAST_YEAR));
  });

  it("suggests the bills on the Payments page and opens Find payment there", async () => {
    await seedBills(t);
    const user = userEvent.setup();
    render(<PaymentsPage repos={t.repos} />);

    const panel = await screen.findByRole("region", { name: "Bills to pay" });
    expect(panel.textContent).toContain("Sample Water Co");
    await user.click(
      within(panel).getByRole("button", { name: `Find payment: Sample Water Co Nov ${LAST_YEAR}` }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Sample Water Co");
  });

  it("shows nothing when no bill is overdue or due soon", async () => {
    const payee = await t.repos.payees.insert({ name: "Sample Paid Co" });
    const bill = await t.repos.bills.createBill(payee.id, `${THIS_YEAR}-01`);
    await t.repos.bills.updateFields(bill.id, { due_date: inDays(40), reviewed: true });
    render(<PaymentsPage repos={t.repos} />);
    await screen.findByRole("heading", { level: 1, name: "Payments" });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("region", { name: "Bills to pay" })).toBeNull();
  });
});

describe("recurring bills in Bills to pay (the Dashboard's due and overdue)", () => {
  let t: TestDb;
  let lib: FakeLibrary;

  beforeEach(() => {
    // Fixed clock: 2026-03-20. Every value below is invented.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 2, 20, 12));
    t = openTestDb();
    lib = createFakeLibrary();
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd, args) => lib.handle(cmd, args));
  });

  afterEach(() => {
    cleanup();
    t.close();
    window.localStorage.clear();
    vi.useRealTimers();
  });

  async function seedRecurring() {
    const bank = await t.repos.accounts.insert({ name: "Sample Checking", kind: "checking" });
    const cat = await t.repos.categories.insert({ name: "Sample Utilities" });
    const power = await t.repos.payees.insert({
      name: "Sample Power Co",
      default_account_id: bank.id,
      default_category_id: cat.id,
    });
    const net = await t.repos.payees.insert({ name: "Sample Net Co" });
    const gym = await t.repos.payees.insert({ name: "Sample Gym Co" });
    await t.repos.recurringBills.insert({
      payee_id: power.id,
      frequency: "monthly",
      due_day: 5,
      expected_amount_cents: 8000,
    });
    await t.repos.recurringBills.insert({
      payee_id: net.id,
      frequency: "monthly",
      due_day: 28,
      expected_amount_cents: 6000,
    });
    await t.repos.recurringBills.insert({
      payee_id: gym.id,
      frequency: "monthly",
      due_day: 10,
      expected_amount_cents: 3000,
    });
    // The gym bill is paid this month, so it is not listed.
    await t.repos.payments.insert({
      payee_id: gym.id,
      account_id: bank.id,
      category_id: cat.id,
      date: "2026-03-10",
      amount_cents: 3000,
      memo: null,
      source: "manual",
    });
    return { power, net, gym, bank, cat };
  }

  it("counts a bill as overdue only after its due date in the current month", () => {
    expect(getDefaultAsOfDate(2026, 3, "2026-03-20")).toBe("2026-03-20");
    expect(getDefaultAsOfDate(2026, 2, "2026-03-20")).toBe("2026-02-28");
    expect(getDefaultAsOfDate(2026, 4, "2026-03-20")).toBe("2026-04-01");
  });

  it("lists unpaid recurring bills on the Bills Grid and marks their month cells", async () => {
    await seedRecurring();
    render(<BillsGridPage repos={t.repos} initialYear={2026} />);

    const panel = await screen.findByRole("region", { name: "Bills to pay" });
    expect(panel.textContent).toContain("1 overdue");
    expect(panel.textContent).toContain("1 due in the next 14 days");
    const rows = within(panel).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("Sample Power Co");
    expect(rows[0].textContent).toContain("15 days late");
    expect(rows[0].textContent).toContain("$80.00");
    expect(rows[1].textContent).toContain("Sample Net Co");
    expect(rows[1].textContent).toContain("Due in 8 days");
    expect(panel.textContent).not.toContain("Sample Gym Co");

    // Both payees get grid rows (no payments this year) and pass the default status filter.
    const powerCell = await screen.findByRole("button", {
      name: "Record payment Sample Power Co March 2026",
    });
    expect(powerCell.textContent).toContain("Overdue");
    expect(powerCell.closest("td")?.className).toContain("bills-grid-cell--overdue");
    const netCell = screen.getByRole("button", { name: "Record payment Sample Net Co March 2026" });
    expect(netCell.textContent).toContain("Due");
  });

  it("opens the cell with the expected amount ready to add", async () => {
    await seedRecurring();
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={2026} />);
    await user.click(
      await screen.findByRole("button", { name: "Record payment: Sample Power Co Mar 2026" }),
    );
    const amount = (await screen.findByLabelText("Amount")) as HTMLInputElement;
    expect(amount.value).toBe("80.00");
    expect((screen.getByLabelText("Date") as HTMLInputElement).value).toBe("2026-03-20");
  });

  it("opens quick add on Payments with the payee, its defaults and the amount filled in", async () => {
    const { bank, cat } = await seedRecurring();
    const user = userEvent.setup();
    render(<PaymentsPage repos={t.repos} />);
    await user.click(
      await screen.findByRole("button", { name: "Record payment: Sample Power Co Mar 2026" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByLabelText("Payee") as HTMLInputElement).value).toBe(
      "Sample Power Co",
    );
    expect((within(dialog).getByLabelText("Amount") as HTMLInputElement).value).toBe("80.00");
    await waitFor(() =>
      expect((within(dialog).getByLabelText("Account") as HTMLSelectElement).value).toBe(
        String(bank.id),
      ),
    );
    expect((within(dialog).getByLabelText("Category") as HTMLSelectElement).value).toBe(
      String(cat.id),
    );
  });

  it("lists a month once when it has both a statement bill and a recurring bill", async () => {
    const { power } = await seedRecurring();
    const bill = await t.repos.bills.createBill(power.id, "2026-03");
    await t.repos.bills.updateFields(bill.id, {
      amount_due_cents: 8150,
      due_date: "2026-03-05",
      reviewed: true,
    });
    render(<PaymentsPage repos={t.repos} />);
    const panel = await screen.findByRole("region", { name: "Bills to pay" });
    const powerRows = within(panel)
      .getAllByRole("listitem")
      .filter((r) => r.textContent?.includes("Sample Power Co"));
    expect(powerRows).toHaveLength(1);
    expect(powerRows[0].textContent).toContain("$81.50");
    expect(within(powerRows[0]).getByRole("button").textContent).toBe("Find payment");
  });
});

describe("Bills from another year (BG-1)", () => {
  let t: TestDb;
  let lib: FakeLibrary;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2027, 0, 1, 12, 0, 0));
    window.localStorage.setItem("finapp.bills.showAll", "true");
    window.localStorage.setItem("finapp.bills.statusFilter", '["due"]');
    t = openTestDb();
    lib = createFakeLibrary();
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd, args) => lib.handle(cmd, args));
  });

  afterEach(() => {
    cleanup();
    t.close();
    window.localStorage.clear();
    vi.useRealTimers();
  });

  it("names a December bill due in January in the 2027 grid and opens it in 2026", async () => {
    const payee = await t.repos.payees.insert({ name: "Sample Electric Co" });
    const bill = await t.repos.bills.createBill(payee.id, "2026-12");
    await t.repos.bills.updateFields(bill.id, {
      amount_due_cents: 5125,
      due_date: "2027-01-05",
      reviewed: true,
    });
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={2027} />);

    const notice = await screen.findByText(/Not in the 2027 grid: 1 bill due from 2026/);
    // The status-filter empty state names the bill instead of saying none exist.
    expect((await screen.findByText(/No due bills in 2027/)).parentElement?.textContent).toContain(
      "1 bill due from 2026",
    );
    expect(notice).toBeTruthy();
    // The notice is an info alert (role status) around the text only, not the action button.
    const alert = notice.closest('[role="status"]') as HTMLElement;
    expect(alert.classList.contains("ui-alert--info")).toBe(true);
    expect(alert.textContent).toContain("Not in the 2027 grid");
    expect(within(alert).queryByRole("button")).toBeNull();
    expect(screen.getByRole("button", { name: "Show 2026" }).closest('[role="status"]')).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show 2026" }));

    await waitFor(() =>
      expect((screen.getByLabelText("Grid year") as HTMLInputElement).value).toBe("2026"),
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Sample Electric Co");
    await waitFor(() =>
      expect(screen.getByRole("rowheader", { name: "Sample Electric Co" })).toBeTruthy(),
    );
    expect(screen.queryByText(/Not in the 2026 grid/)).toBeNull();
  });

  it("shows every unpaid recurring bill of the grid year, not only the next 14 days", async () => {
    window.localStorage.removeItem("finapp.bills.showAll");
    window.localStorage.removeItem("finapp.bills.statusFilter");
    const early = await t.repos.payees.insert({ name: "Sample Rent Co" });
    const late = await t.repos.payees.insert({ name: "Sample Cable Co" });
    const spring = await t.repos.payees.insert({ name: "Sample Tax Co" });
    await t.repos.recurringBills.insert({
      payee_id: early.id,
      frequency: "monthly",
      due_day: 9,
      expected_amount_cents: 90000,
    });
    await t.repos.recurringBills.insert({
      payee_id: late.id,
      frequency: "monthly",
      due_day: 28,
      expected_amount_cents: 6000,
    });
    await t.repos.recurringBills.insert({
      payee_id: spring.id,
      frequency: "annual",
      due_day: 15,
      anchor_month: 3,
      expected_amount_cents: 12000,
    });
    render(<BillsGridPage repos={t.repos} initialYear={2027} />);

    const grid = await screen.findByRole("table", { name: "Bills grid 2027" });
    const rowOf = (name: string) =>
      within(grid)
        .getAllByRole("row")
        .find((r) => r.textContent?.includes(name)) as HTMLElement;
    await waitFor(() => expect(rowOf("Sample Cable Co")).toBeTruthy());
    expect(rowOf("Sample Rent Co").textContent).toContain("2027-01-09");
    expect(rowOf("Sample Cable Co").textContent).toContain("2027-01-28");
    expect(rowOf("Sample Tax Co").textContent).toContain("2027-03-15");
  });

  it("shows no recurring row or Overdue marker in a past-year grid", async () => {
    window.localStorage.removeItem("finapp.bills.showAll");
    window.localStorage.removeItem("finapp.bills.statusFilter");
    const payee = await t.repos.payees.insert({ name: "Sample Gas Co" });
    await t.repos.recurringBills.insert({
      payee_id: payee.id,
      frequency: "monthly",
      due_day: 12,
      expected_amount_cents: 4000,
    });
    const { container } = render(<BillsGridPage repos={t.repos} initialYear={2025} />);
    await screen.findByRole("heading", { level: 1, name: "Bills Grid" });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("rowheader", { name: "Sample Gas Co" })).toBeNull();
    expect(container.querySelector(".bills-status--overdue")).toBeNull();
  });

  it("matches the Dashboard for a bill due on the last day of a past month", async () => {
    window.localStorage.removeItem("finapp.bills.showAll");
    window.localStorage.removeItem("finapp.bills.statusFilter");
    vi.setSystemTime(new Date(2027, 2, 10, 12));
    const payee = await t.repos.payees.insert({ name: "Sample Trash Co" });
    await t.repos.recurringBills.insert({
      payee_id: payee.id,
      frequency: "monthly",
      due_day: 31,
      expected_amount_cents: 2500,
    });
    const january = await getRecurringDashboardMonth(t.repos, {
      year: 2027,
      month: 1,
      toleranceCents: 500,
    });
    const expected = [...january.overdue, ...january.due].map((i) => i.due_date);
    expect(expected).toEqual(["2027-01-31"]);
    render(<BillsGridPage repos={t.repos} initialYear={2027} />);
    const grid = await screen.findByRole("table", { name: "Bills grid 2027" });
    const row = await waitFor(() => {
      const r = within(grid)
        .getAllByRole("row")
        .find((x) => x.textContent?.includes("Sample Trash Co"));
      expect(r).toBeTruthy();
      return r as HTMLElement;
    });
    expect(row.textContent).toContain("2027-01-31");
  });

  it("logs no warning when the desktop bridge is missing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    invokeMock.mockReset();
    invokeMock.mockRejectedValue(
      new TypeError("Cannot read properties of undefined (reading 'invoke')"),
    );
    render(<BillsGridPage repos={t.repos} initialYear={2027} />);
    await screen.findByRole("heading", { level: 1, name: "Bills Grid" });
    await new Promise((r) => setTimeout(r, 20));
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
