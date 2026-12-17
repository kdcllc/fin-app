// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Repositories } from "../src/core";

const dashboardSpy = vi.hoisted(() => ({ calls: [] as Array<{ year: number; month: number }> }));

vi.mock("../src/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core")>();
  return {
    ...actual,
    getRecurringDashboardMonth: (
      repos: Parameters<typeof actual.getRecurringDashboardMonth>[0],
      opts: Parameters<typeof actual.getRecurringDashboardMonth>[1],
    ) => {
      dashboardSpy.calls.push({ year: opts.year, month: opts.month });
      return actual.getRecurringDashboardMonth(repos, opts);
    },
  };
});
import { DashboardPage } from "../src/pages/DashboardPage";
import { openTestDb, type TestDb } from "./support/test-db";

/** Pins only Date so user-event timers keep running; afterEach restores real timers. */
function pinClock(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-05-15T12:00:00"));
}

const NO_DEFINITIONS = "No recurring definitions yet. Add one above or accept a suggestion below.";
const NO_SUGGESTIONS =
  "No suggestions right now. Import more history or add recurring bills manually.";

async function seedMonthlyPayments(
  t: TestDb,
  payeeId: number,
  accountId: number,
  dates: string[],
  amountCents: number,
): Promise<void> {
  for (const date of dates) {
    await t.repos.payments.insert({
      payee_id: payeeId,
      account_id: accountId,
      date,
      amount_cents: amountCents,
      source: "manual",
    });
  }
}

describe("DashboardPage", () => {
  let fixtureDb: TestDb | null = null;

  beforeEach(() => {
    fixtureDb = openTestDb();
  });

  afterEach(() => {
    fixtureDb?.close();
    fixtureDb = null;
    vi.useRealTimers();
    cleanup();
  });

  function db(): TestDb {
    if (!fixtureDb) throw new Error("fixture db not available");
    return fixtureDb;
  }

  it("shows a loading state, then explicit empty states with no recurring definitions", async () => {
    render(<DashboardPage repos={db().repos} initialYear={2026} initialMonth={1} />);

    expect(screen.getByText("Loading dashboard…")).toBeTruthy();

    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await screen.findByText(NO_DEFINITIONS);
    expect(screen.queryByText("Loading dashboard…")).toBeNull();
    expect(screen.getByText("No unpaid bills are currently due this month.")).toBeTruthy();
    expect(screen.getByText("No recurring bills have been matched yet this month.")).toBeTruthy();
    expect(screen.getByText("No overdue recurring bills for this month.")).toBeTruthy();
    expect(screen.getByText(NO_SUGGESTIONS)).toBeTruthy();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("shows the getting started card for an empty book and opens a page from it", async () => {
    const onOpenPage = vi.fn();
    render(
      <DashboardPage
        repos={db().repos}
        initialYear={2026}
        initialMonth={1}
        onOpenPage={onOpenPage}
      />,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Import a bank statement" }));
    expect(onOpenPage).toHaveBeenCalledWith("statements");
  });

  it("hides the card once the book has a transaction, whatever year is shown", async () => {
    const t = db();
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const shop = await t.repos.payees.insert({
      name: "Corner Shop",
      default_account_id: checking.id,
    });
    await t.repos.payments.insert({
      payee_id: shop.id,
      account_id: checking.id,
      date: "2019-03-04",
      amount_cents: 1250,
      source: "manual",
    });
    render(
      <DashboardPage repos={t.repos} initialYear={2026} initialMonth={1} onOpenPage={vi.fn()} />,
    );
    await screen.findByText(NO_DEFINITIONS);
    expect(screen.queryByRole("button", { name: "Import a bank statement" })).toBeNull();
  });

  async function addTransaction(t: TestDb) {
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const shop = await t.repos.payees.insert({
      name: "Corner Shop",
      default_account_id: checking.id,
    });
    await t.repos.payments.insert({
      payee_id: shop.id,
      account_id: checking.id,
      date: "2019-03-04",
      amount_cents: 1250,
      source: "manual",
    });
  }

  it("drops the card after a transaction is added and Refresh is pressed", async () => {
    const t = db();
    render(
      <DashboardPage repos={t.repos} initialYear={2026} initialMonth={1} onOpenPage={vi.fn()} />,
    );
    await screen.findByRole("button", { name: "Import a bank statement" });
    await addTransaction(t);
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Import a bank statement" })).toBeNull(),
    );
  });

  it("drops the card when the Dashboard is shown again", async () => {
    const t = db();
    const holder = document.createElement("div");
    holder.hidden = true;
    document.body.appendChild(holder);
    render(
      <DashboardPage repos={t.repos} initialYear={2026} initialMonth={1} onOpenPage={vi.fn()} />,
      {
        container: holder.appendChild(document.createElement("div")),
      },
    );
    await screen.findByRole("button", { name: "Import a bank statement", hidden: true });
    await addTransaction(t);
    holder.hidden = false;
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Import a bank statement" })).toBeNull(),
    );
    holder.remove();
  });

  it("hides the card and keeps the page when the check fails", async () => {
    const t = db();
    const repos = {
      ...t.repos,
      entityActivity: {
        ...t.repos.entityActivity,
        years: async () => {
          throw new Error("boom");
        },
      },
    } as typeof t.repos;
    render(
      <DashboardPage repos={repos} initialYear={2026} initialMonth={1} onOpenPage={vi.fn()} />,
    );
    await screen.findByText(NO_DEFINITIONS);
    expect(screen.queryByRole("button", { name: "Import a bank statement" })).toBeNull();
  });

  it("warns when there is no active payee to attach a recurring bill to", async () => {
    render(<DashboardPage repos={db().repos} initialYear={2026} initialMonth={1} />);
    await screen.findByText(
      "No active payees found. Create a payee before adding recurring bills.",
    );
  });

  it("summarizes due, paid, overdue and month-to-date figures with status badges", async () => {
    const t = db();
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const power = await t.repos.payees.insert({
      name: "Power Co",
      default_account_id: checking.id,
    });
    const water = await t.repos.payees.insert({
      name: "Water Co",
      default_account_id: checking.id,
    });
    await t.repos.recurringBills.insert({
      payee_id: power.id,
      frequency: "monthly",
      due_day: 3,
      expected_amount_cents: 123456,
    });
    await t.repos.recurringBills.insert({
      payee_id: water.id,
      frequency: "monthly",
      due_day: 5,
      expected_amount_cents: null,
    });
    await seedMonthlyPayments(t, power.id, checking.id, ["2026-04-03"], 123456);

    render(<DashboardPage repos={t.repos} initialYear={2026} initialMonth={4} />);

    const summary = await screen.findByRole("region", { name: "Dashboard summary" });
    expect(within(summary).getByText("Month to date spent")).toBeTruthy();
    expect(within(summary).getByText("$1,234.56")).toBeTruthy();
    expect(within(summary).getByText("Needs attention")).toBeTruthy();

    const paidList = screen.getByRole("heading", { name: "Paid this month" }).closest("section");
    expect(paidList).not.toBeNull();
    expect(within(paidList as HTMLElement).getByText("Paid")).toBeTruthy();
    expect(within(paidList as HTMLElement).getByText(/Power Co matched/)).toBeTruthy();

    const overdueList = screen.getByRole("heading", { name: "Overdue" }).closest("section");
    expect(overdueList).not.toBeNull();
    // Card title plus the status badge.
    expect(within(overdueList as HTMLElement).getAllByText("Overdue")).toHaveLength(2);
    expect(
      within(overdueList as HTMLElement).getByText(
        /Water Co overdue since 2026-04-05 \(monthly, expected Variable\)/,
      ),
    ).toBeTruthy();
  });

  it("lists upcoming bills as due when the month has not ended", async () => {
    const t = db();
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const power = await t.repos.payees.insert({
      name: "Power Co",
      default_account_id: checking.id,
    });
    await t.repos.recurringBills.insert({
      payee_id: power.id,
      frequency: "monthly",
      due_day: 28,
      expected_amount_cents: 5000,
    });

    // Year far in the future with a month whose last day is the due day: not yet overdue.
    render(<DashboardPage repos={t.repos} initialYear={2027} initialMonth={2} />);

    const dueList = (await screen.findByRole("heading", { name: "Due this month" })).closest(
      "section",
    );
    await waitFor(() => {
      expect(within(dueList as HTMLElement).getByText(/Power Co due 2027-02-28/)).toBeTruthy();
    });
    expect(within(dueList as HTMLElement).getByText("Due")).toBeTruthy();
  });

  it("shows a warning when a recurring bill references a missing payee", async () => {
    const t = db();
    const power = await t.repos.payees.insert({ name: "Power Co" });
    await t.repos.recurringBills.insert({
      payee_id: power.id,
      frequency: "monthly",
      due_day: 3,
      expected_amount_cents: 5000,
    });
    const repos: Repositories = {
      ...t.repos,
      payees: { ...t.repos.payees, list: async () => [] },
    };

    render(<DashboardPage repos={repos} initialYear={2026} initialMonth={4} />);

    const warning = await screen.findByText(/references missing payee id/);
    expect(warning.closest("[role='status']")).not.toBeNull();
    expect(screen.getByText(`Payee ${power.id}`)).toBeTruthy();
  });

  it("changes the month and year and refreshes on demand", async () => {
    const t = db();
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const power = await t.repos.payees.insert({
      name: "Power Co",
      default_account_id: checking.id,
    });
    await t.repos.recurringBills.insert({
      payee_id: power.id,
      frequency: "monthly",
      due_day: 3,
      expected_amount_cents: 5000,
    });
    const user = userEvent.setup();
    render(<DashboardPage repos={t.repos} initialYear={2026} initialMonth={4} />);

    await screen.findByText(/Power Co overdue since 2026-04-03/);
    await user.selectOptions(screen.getByLabelText("Dashboard month"), "5");
    await screen.findByText(/Power Co overdue since 2026-05-03/);

    fireEvent.change(screen.getByLabelText("Dashboard year"), { target: { value: "2025" } });
    await screen.findByText(/Power Co overdue since 2025-05-03/);

    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText(/Power Co overdue since 2025-05-03/);
  });

  it("marks Refresh aria-disabled while loading and ignores clicks until it settles", async () => {
    const t = db();
    const user = userEvent.setup();
    let hold = false;
    let release: (() => void) | null = null;
    let listCalls = 0;
    const realList = t.repos.recurringBills.list.bind(t.repos.recurringBills);
    const repos = {
      ...t.repos,
      recurringBills: {
        ...t.repos.recurringBills,
        list: async (...args: Parameters<typeof realList>) => {
          listCalls += 1;
          if (hold) {
            hold = false;
            await new Promise<void>((resolve) => (release = resolve));
          }
          return realList(...args);
        },
      },
    } as Repositories;
    render(<DashboardPage repos={repos} initialYear={2026} initialMonth={1} />);
    await screen.findByText(NO_DEFINITIONS);
    const refresh = screen.getByRole("button", { name: "Refresh" });
    await waitFor(() => expect(refresh.getAttribute("aria-disabled")).toBeNull());
    // The initial load is exactly one refresh; a refresh may read the bill list more than once.
    const perRefresh = listCalls;
    expect(perRefresh).toBeGreaterThan(0);

    hold = true;
    await user.click(refresh);
    await waitFor(() => expect(refresh.getAttribute("aria-disabled")).toBe("true"));
    await user.click(refresh); // ignored while loading

    release!();
    await waitFor(() => expect(refresh.getAttribute("aria-disabled")).toBeNull());
    expect(listCalls).toBe(2 * perRefresh); // initial load + one refresh, not two
  });

  it("surfaces an invalid tolerance as an alert and recovers through Retry", async () => {
    const user = userEvent.setup();
    render(<DashboardPage repos={db().repos} initialYear={2026} initialMonth={1} />);
    await screen.findByText(NO_DEFINITIONS);

    await user.clear(screen.getByLabelText("Amount tolerance"));
    await user.type(screen.getByLabelText("Amount tolerance"), "abc");

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/Tolerance must be a whole number of cents/);
    expect(screen.queryByRole("region", { name: "Dashboard summary" })).toBeNull();

    // Retry with the same invalid input keeps the alert.
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Tolerance must be/);

    // Fixing the input reloads the dashboard and clears the alert.
    await user.clear(screen.getByLabelText("Amount tolerance"));
    await user.type(screen.getByLabelText("Amount tolerance"), "500");
    await screen.findByRole("region", { name: "Dashboard summary" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("validates the recurring bill form before saving", async () => {
    const t = db();
    const power = await t.repos.payees.insert({ name: "Power Co" });
    const user = userEvent.setup();
    render(<DashboardPage repos={t.repos} initialYear={2026} initialMonth={4} />);
    await screen.findByRole("option", { name: "Power Co" });

    await user.click(screen.getByRole("button", { name: "Add recurring bill" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Choose a payee for the recurring bill.",
    );

    await user.selectOptions(screen.getByLabelText("Recurring payee"), String(power.id));
    await user.clear(screen.getByLabelText("Recurring due day"));
    await user.type(screen.getByLabelText("Recurring due day"), "40");
    await user.click(screen.getByRole("button", { name: "Add recurring bill" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Due day must be from 1 to 31.",
    );

    await user.clear(screen.getByLabelText("Recurring due day"));
    await user.type(screen.getByLabelText("Recurring due day"), "3");
    await user.type(screen.getByLabelText("Recurring expected amount"), "abc");
    await user.click(screen.getByRole("button", { name: "Add recurring bill" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /Expected amount must be valid currency/,
    );
    expect(await t.repos.recurringBills.list()).toHaveLength(0);
  });

  it("supports recurring create, edit, archive, activate and confirmed delete", async () => {
    const t = db();
    const power = await t.repos.payees.insert({ name: "Power Co" });
    const user = userEvent.setup();
    render(<DashboardPage repos={t.repos} initialYear={2026} initialMonth={4} />);
    await screen.findByRole("option", { name: "Power Co" });

    await user.selectOptions(screen.getByLabelText("Recurring payee"), String(power.id));
    await user.clear(screen.getByLabelText("Recurring due day"));
    await user.type(screen.getByLabelText("Recurring due day"), "3");
    await user.type(screen.getByLabelText("Recurring expected amount"), "1,050.00");
    await user.click(screen.getByRole("button", { name: "Add recurring bill" }));

    await screen.findByText("Recurring bill created.");
    const table = await screen.findByRole("table", { name: "Recurring bills" });
    expect(within(table).getByText("$1,050.00")).toBeTruthy();
    expect((await t.repos.recurringBills.list())[0]).toMatchObject({
      payee_id: power.id,
      due_day: 3,
      expected_amount_cents: 105000,
    });

    await user.click(within(table).getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("button", { name: "Save recurring bill" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Cancel edit" }));
    expect(screen.getByRole("button", { name: "Add recurring bill" })).toBeTruthy();

    await user.click(within(table).getByRole("button", { name: "Edit" }));
    await user.clear(screen.getByLabelText("Recurring due day"));
    await user.type(screen.getByLabelText("Recurring due day"), "7");
    await user.click(screen.getByRole("button", { name: "Save recurring bill" }));
    await screen.findByText("Recurring bill updated.");
    expect((await t.repos.recurringBills.list())[0].due_day).toBe(7);

    await user.click(screen.getByRole("button", { name: "Archive" }));
    await screen.findByText("Recurring bill archived.");
    await user.click(screen.getByRole("button", { name: "Activate" }));
    await screen.findByText("Recurring bill re-activated.");

    // Cancel keeps the row; confirm removes it.
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await t.repos.recurringBills.list()).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Delete recurring bill" }));
    await screen.findByText("Recurring bill deleted.");
    expect(await t.repos.recurringBills.list()).toHaveLength(0);
    await screen.findByText(NO_DEFINITIONS);
  });

  it("dismisses a suggestion", async () => {
    pinClock();
    const t = db();
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const power = await t.repos.payees.insert({
      name: "Power Co",
      default_account_id: checking.id,
    });
    await seedMonthlyPayments(
      t,
      power.id,
      checking.id,
      ["2026-01-03", "2026-02-03", "2026-03-03", "2026-04-03"],
      5000,
    );

    const user = userEvent.setup();
    render(<DashboardPage repos={t.repos} initialYear={2026} initialMonth={4} />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });

    await user.click(await screen.findByRole("button", { name: "Dismiss" }));
    expect(await screen.findByText("Dismiss suggestion?")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Keep" }));
    expect(screen.queryByText("Dismissed recurring suggestion for Power Co.")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    await user.click(await screen.findByRole("button", { name: "Confirm dismiss" }));
    await screen.findByText("Dismissed recurring suggestion for Power Co.");
    await screen.findByText(NO_SUGGESTIONS);
  });

  it("persists accepted and edited suggestions deterministically across remount", async () => {
    pinClock();
    const t = db();
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const power = await t.repos.payees.insert({
      name: "Power Co",
      default_account_id: checking.id,
    });
    const water = await t.repos.payees.insert({
      name: "Water Co",
      default_account_id: checking.id,
    });
    await seedMonthlyPayments(
      t,
      power.id,
      checking.id,
      ["2026-01-03", "2026-02-03", "2026-03-03", "2026-04-03"],
      5000,
    );
    await seedMonthlyPayments(
      t,
      water.id,
      checking.id,
      ["2026-01-07", "2026-02-07", "2026-03-07", "2026-04-07"],
      6000,
    );

    const user = userEvent.setup();
    let view = render(<DashboardPage repos={t.repos} initialYear={2026} initialMonth={4} />);

    await screen.findByText("Power Co", { selector: "strong" });
    await screen.findByText("Water Co", { selector: "strong" });

    const powerSuggestion = screen.getByText("Power Co", { selector: "strong" }).closest("li");
    if (!powerSuggestion) throw new Error("missing Power Co suggestion row");
    await user.click(within(powerSuggestion).getByRole("button", { name: "Accept" }));
    await screen.findByText("Accepted recurring suggestion for Power Co.");

    expect(await t.repos.recurringBills.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          payee_id: power.id,
          frequency: "monthly",
          due_day: 3,
          expected_amount_cents: 5000,
          anchor_month: 1,
          anchor_phase: 1,
          active: true,
        }),
      ]),
    );

    view.unmount();
    view = render(<DashboardPage repos={t.repos} initialYear={2026} initialMonth={4} />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    const waterSuggestion = await screen.findByText("Water Co", { selector: "strong" });
    expect(screen.queryByText("Power Co", { selector: "strong" })).toBeNull();
    const waterRow = waterSuggestion.closest("li");
    if (!waterRow) throw new Error("missing Water Co suggestion row");

    await user.click(within(waterRow).getByRole("button", { name: "Edit before accept" }));
    // Cancel returns to the read-only suggestion, then edit again.
    await user.click(within(waterRow).getByRole("button", { name: "Cancel" }));
    await user.click(within(waterRow).getByRole("button", { name: "Edit before accept" }));

    const dueDayInput = within(waterRow).getByLabelText("Due day");
    await user.clear(dueDayInput);
    await user.type(dueDayInput, "9");
    const amountInput = within(waterRow).getByLabelText("Expected amount");
    expect((amountInput as HTMLInputElement).value).toBe("60.00");
    await user.clear(amountInput);
    await user.type(amountInput, "61.25");
    await user.click(within(waterRow).getByRole("button", { name: "Accept edited" }));
    await screen.findByText("Accepted recurring suggestion for Water Co.");

    expect(await t.repos.recurringBills.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          payee_id: water.id,
          frequency: "monthly",
          due_day: 9,
          expected_amount_cents: 6125,
          active: true,
        }),
      ]),
    );

    view.unmount();
    render(<DashboardPage repos={t.repos} initialYear={2026} initialMonth={4} />);
    await screen.findByText(NO_SUGGESTIONS);
  });

  it("rejects an invalid suggestion edit with an alert", async () => {
    pinClock();
    const t = db();
    const checking = await t.repos.accounts.insert({ name: "Checking", kind: "checking" });
    const power = await t.repos.payees.insert({
      name: "Power Co",
      default_account_id: checking.id,
    });
    await seedMonthlyPayments(
      t,
      power.id,
      checking.id,
      ["2026-01-03", "2026-02-03", "2026-03-03", "2026-04-03"],
      5000,
    );
    const user = userEvent.setup();
    render(<DashboardPage repos={t.repos} initialYear={2026} initialMonth={4} />);

    const row = (await screen.findByText("Power Co", { selector: "strong" })).closest("li");
    if (!row) throw new Error("missing suggestion row");
    await user.click(within(row).getByRole("button", { name: "Edit before accept" }));
    await user.clear(within(row).getByLabelText("Due day"));
    await user.type(within(row).getByLabelText("Due day"), "99");
    await user.click(within(row).getByRole("button", { name: "Accept edited" }));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "Suggestion due day must be from 1 to 31.",
    );
    expect(await t.repos.recurringBills.list()).toHaveLength(0);
  });

  it("falls back to the current year for an invalid initialYear and rejects an invalid typed year", async () => {
    dashboardSpy.calls.length = 0;
    render(<DashboardPage repos={db().repos} initialYear={0} initialMonth={1} />);
    await screen.findByText(NO_DEFINITIONS);
    const currentYear = new Date().getFullYear();
    const yearInput = screen.getByLabelText("Dashboard year") as HTMLInputElement;
    expect(yearInput.value).toBe(String(currentYear));
    expect(document.body.textContent).not.toMatch(/\b0-\d\d/);
    expect(dashboardSpy.calls.every((c) => c.year === currentYear)).toBe(true);

    dashboardSpy.calls.length = 0;
    fireEvent.change(yearInput, { target: { value: "0" } });
    expect(await screen.findByText("Enter a year between 1900 and 2200")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(dashboardSpy.calls.some((c) => c.year === 0)).toBe(false);
    expect(document.body.textContent).not.toMatch(/\b0-\d\d/);
  });
});
