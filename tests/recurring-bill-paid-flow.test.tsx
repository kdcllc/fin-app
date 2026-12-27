// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createFakeLibrary, type FakeLibrary } from "./fixtures/bills/fake-library";
import { openTestDb, type TestDb } from "./support/test-db";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

import { getRecurringDashboardMonth } from "../src/core";
import { BillsGridPage } from "../src/pages/BillsGridPage";
import { PaymentsPage } from "../src/pages/PaymentsPage";
import { DashboardPage } from "../src/pages/DashboardPage";
import { RecurringMonth } from "../src/pages/dashboard/RecurringMonth";

// Fixed clock 2026-03-20; every value is invented.
describe("recording a payment for a recurring bill", () => {
  let t: TestDb;
  let lib: FakeLibrary;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 2, 20, 12));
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
    vi.useRealTimers();
  });

  async function seed(opts: { archived?: boolean; dueDay?: number } = {}) {
    const bank = await t.repos.accounts.insert({ name: "Sample Checking", kind: "checking" });
    const power = await t.repos.payees.insert({
      name: "Sample Power Co",
      default_account_id: bank.id,
    });
    const bill = await t.repos.recurringBills.insert({
      payee_id: power.id,
      frequency: "monthly",
      due_day: opts.dueDay ?? 5,
      expected_amount_cents: 8000,
    });
    if (opts.archived) await t.repos.payees.update(power.id, { archived: true });
    return { bank, power, bill };
  }

  async function recordFromTile(amount: string, name = "Record payment: Sample Power Co Mar 2026") {
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name }));
    const dialog = await screen.findByRole("dialog");
    const amountBox = within(dialog).getByLabelText("Amount");
    await user.clear(amountBox);
    await user.type(amountBox, amount);
    await waitFor(() =>
      expect((within(dialog).getByLabelText("Account") as HTMLSelectElement).value).not.toBe(""),
    );
    await user.click(within(dialog).getByRole("button", { name: /^(Save|Add|Create)/ }));
  }

  it("a different amount leaves Bills to pay, shows 'usually about' and links the payment", async () => {
    const { bill } = await seed();
    render(<PaymentsPage repos={t.repos} />);
    await recordFromTile("87.12");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Bills to pay" })).toBeNull());

    const links = await t.repos.recurringBills.listPaymentLinks({ recurring_bill_id: bill.id });
    expect(links).toHaveLength(1);
    expect(links[0].period).toBe("2026-03");

    const month = await getRecurringDashboardMonth(t.repos, {
      year: 2026,
      month: 3,
      toleranceCents: 500,
      asOfDate: "2026-03-20",
    });
    expect(month.paid).toHaveLength(1);
    render(<RecurringMonth month={month} monthName="March" />);
    expect(screen.getByText(/usually about/).parentElement?.textContent).toBe(
      "Paid $87.12 · usually about $80.00",
    );
  });

  it("an archived payee's bill is paid from the prefilled form without a second payee", async () => {
    await seed({ archived: true });
    const before = (await t.repos.payees.list({ includeArchived: true })).length;
    render(<PaymentsPage repos={t.repos} />);
    await recordFromTile("80.00");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Bills to pay" })).toBeNull());
    expect((await t.repos.payees.list({ includeArchived: true })).length).toBe(before);
    expect(await t.repos.recurringBills.listPaymentLinks()).toHaveLength(1);
  });

  it("lists next month's bill due inside 14 days and links its payment to next month", async () => {
    const { bill } = await seed({ dueDay: 2 });
    // March's occurrence is already paid, so only April's is listed (due Apr 2).
    await t.repos.payments.insert({
      payee_id: (await t.repos.payees.list({ includeArchived: true }))[0].id,
      account_id: (await t.repos.accounts.list())[0].id,
      date: "2026-03-02",
      amount_cents: 8000,
      source: "manual",
    });
    render(<PaymentsPage repos={t.repos} />);
    await recordFromTile("80.00", "Record payment: Sample Power Co Apr 2026");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Bills to pay" })).toBeNull());
    const links = await t.repos.recurringBills.listPaymentLinks({ recurring_bill_id: bill.id });
    expect(links.map((l) => l.period)).toEqual(["2026-04"]);
  });

  it("Bills Grid marker: a different amount clears the marker and links the payment", async () => {
    const { bill } = await seed();
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={2026} />);
    await user.click(
      await screen.findByRole("button", { name: "Record payment: Sample Power Co Mar 2026" }),
    );
    const amount = await screen.findByLabelText("Amount");
    await user.clear(amount);
    await user.type(amount, "61.40");
    await user.click(screen.getByRole("button", { name: /^(Add payment|Save payment|Add)$/ }));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Record payment Sample Power Co March 2026" }),
      ).toBeNull(),
    );
    const links = await t.repos.recurringBills.listPaymentLinks({ recurring_bill_id: bill.id });
    expect(links.map((l) => l.period)).toEqual(["2026-03"]);
  });

  it("Dashboard entry point: Record payment hands the bill to Payments, and saving links it", async () => {
    const { bill } = await seed();
    const user = userEvent.setup();
    const onOpenPage = vi.fn();
    render(<DashboardPage repos={t.repos} onOpenPage={onOpenPage} />);
    await user.click(
      await screen.findByRole("button", { name: "Record payment: Sample Power Co Mar 2026" }),
    );
    expect(onOpenPage).toHaveBeenCalledTimes(1);
    const [page, params] = onOpenPage.mock.calls[0] as [string, Record<string, unknown>];
    expect(page).toBe("payments");
    cleanup();
    render(<PaymentsPage repos={t.repos} params={params} />);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect((within(dialog).getByLabelText("Account") as HTMLSelectElement).value).not.toBe(""),
    );
    await user.click(within(dialog).getByRole("button", { name: /^(Save|Add|Create)/ }));
    await waitFor(async () =>
      expect(
        (await t.repos.recurringBills.listPaymentLinks({ recurring_bill_id: bill.id })).map(
          (l) => l.period,
        ),
      ).toEqual(["2026-03"]),
    );
  });

  it("the tile clears only after the link is stored (refresh follows linkPayment)", async () => {
    await seed();
    // The payment is dated in February, so only its link says it pays March's bill.
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const repos = {
      ...t.repos,
      recurringBills: {
        ...t.repos.recurringBills,
        linkPayment: async (...a: Parameters<typeof t.repos.recurringBills.linkPayment>) => {
          await gate;
          return t.repos.recurringBills.linkPayment(...a);
        },
      },
    } as typeof t.repos;
    const user = userEvent.setup();
    render(<PaymentsPage repos={repos} />);
    await user.click(
      await screen.findByRole("button", { name: "Record payment: Sample Power Co Mar 2026" }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox", { name: /^Date/ }), {
      target: { value: "2026-02-20" },
    });
    await waitFor(() =>
      expect((within(dialog).getByLabelText("Account") as HTMLSelectElement).value).not.toBe(""),
    );
    await user.click(within(dialog).getByRole("button", { name: /^(Save|Add|Create)/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await new Promise((r) => setTimeout(r, 100));
    expect(
      screen.queryByRole("button", { name: "Record payment: Sample Power Co Mar 2026" }),
    ).not.toBeNull();
    release();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Record payment: Sample Power Co Mar 2026" }),
      ).toBeNull(),
    );
  });

  it("a link that cannot be stored keeps the payment and warns", async () => {
    await seed();
    const repos = {
      ...t.repos,
      recurringBills: {
        ...t.repos.recurringBills,
        linkPayment: async () => {
          throw new Error("disk full");
        },
      },
    } as typeof t.repos;
    const user = userEvent.setup();
    render(<BillsGridPage repos={repos} initialYear={2026} />);
    await user.click(
      await screen.findByRole("button", { name: "Record payment: Sample Power Co Mar 2026" }),
    );
    await user.click(screen.getByRole("button", { name: /^(Add payment|Save payment|Add)$/ }));
    expect(await screen.findByText(/may still show as due/)).toBeTruthy();
    expect(await t.repos.payments.list({ from: "2026-03-01", to: "2026-03-31" })).toHaveLength(1);
  });
});
