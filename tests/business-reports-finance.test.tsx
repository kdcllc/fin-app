// @vitest-environment jsdom
/** Profit & loss and Expenses tabs on a hand-made book. All names and amounts are invented. */
import React, { useCallback } from "react";
import { BookReadOnlyContext } from "../src/book-access";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  getTransactionBusiness,
  listCategoryBusiness,
  setBusinessAccounts,
  setCategoryBusiness,
  setTransactionBusiness,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { BusinessReportsPage } from "../src/pages/business/BusinessReportsPage";
import * as echarts from "echarts";
import { BusinessChart } from "../src/pages/business/reports/BusinessChart";
import { buildReportPdfSpec, useGuardedLoad } from "../src/pages/business/reports/report-export";

const chart = vi.hoisted(() => ({
  setOption: vi.fn(),
  dispose: vi.fn(),
  resize: vi.fn(),
  getDataURL: vi.fn(() => "data:image/png;base64,AAAA"),
}));
vi.mock("echarts", () => ({ init: vi.fn(() => chart) }));

let t: TestDb;
let repos: Repositories;
let biz: number;
const onOpenPage = vi.fn();
const asOfDate = new Date(2026, 5, 15);

async function role(r: string) {
  return (
    await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [r])
  )[0].id;
}
async function account(
  name: string,
  type: "ASSET" | "LIABILITY" | "INCOME" | "EXPENSE",
  root: string,
) {
  const subtype = type === "ASSET" ? "bank" : type === "LIABILITY" ? "credit_card" : null;
  return (await repos.ledger.insertAccount({ name, type, subtype, parent_id: await role(root) }))
    .id;
}
async function txn(
  date: string,
  a: number,
  b: number,
  cents: number,
  payeeId: number | null = null,
) {
  return (
    await repos.ledger.insertTransaction({
      date,
      payee_id: payeeId,
      splits: [
        { account_id: a, amount_cents: cents },
        { account_id: b, amount_cents: -cents },
      ],
    })
  ).id;
}
async function pay(invoice: number, txnId: number | null, cents: number, date: string) {
  await t.db.execute(
    "INSERT INTO invoice_payments (invoice_id, transaction_id, amount_cents, paid_date, source) VALUES (?, ?, ?, ?, 'manual')",
    [invoice, txnId, cents, date],
  );
}

let paperTxn = 0;

/*
 * Same hand-computed book as tests/core/business-finance.test.ts, year 2026 (cents):
 * cash income 158500, expenses 14000 (Supplies 8000, Software 6000), profit 144500;
 * accrual income 148500, profit 134500. Sales tax 8000 (cash). One unlinked payment of 15000.
 */
beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  chart.setOption.mockClear();
  chart.dispose.mockClear();
  onOpenPage.mockReset();
  const bank = await account("Operating", "ASSET", "root_asset");
  const personalCard = await account("Home Card", "LIABILITY", "root_liability");
  const bizCard = await account("Shop Card", "LIABILITY", "root_liability");
  const sales = await account("Sales", "INCOME", "root_income");
  const supplies = await account("Supplies", "EXPENSE", "root_expense");
  const software = await account("Software", "EXPENSE", "root_expense");
  const travel = await account("Travel", "EXPENSE", "root_expense");
  const uncategorized = await role("uncategorized");
  biz = (await createBusiness(repos, { name: "Alpha" })).id;
  await setBusinessAccounts(repos, biz, [bank, bizCard]);
  await t.db.execute("INSERT INTO customers (id, business_id, name) VALUES (1, ?, 'Client')", [
    biz,
  ]);
  await t.db.execute(
    `INSERT INTO invoices (id, business_id, customer_id, kind, status, number, issue_date, total_cents, tax_cents, credits_invoice_id) VALUES
      (1, ?, 1, 'invoice', 'sent', 'X1', '2026-01-05', 100000, 8000, NULL),
      (2, ?, 1, 'invoice', 'sent', 'X2', '2026-02-01', 30000, 0, NULL),
      (3, ?, 1, 'credit_note', 'sent', 'C1', '2026-03-10', 10000, 800, 1)`,
    [biz, biz, biz],
  );
  const t1 = await txn("2026-01-10", bank, sales, 60000);
  const t2 = await txn("2026-01-20", bank, uncategorized, 25000);
  await pay(1, t1, 60000, "2026-01-10");
  await pay(1, t2, 25000, "2026-01-20");
  await pay(1, null, 15000, "2026-02-05");
  const t3 = await txn("2026-02-10", bank, sales, 50000);
  await pay(2, t3, 30000, "2026-02-10");
  await txn("2026-03-05", bank, sales, 7000);
  await txn("2026-03-15", bank, supplies, 4000);
  const paper = (await t.db.execute("INSERT INTO payees (name) VALUES ('Paper Co')")).lastInsertId;
  paperTxn = await txn("2026-04-02", supplies, bank, 12000, paper);
  await txn("2026-04-05", bizCard, bank, 30000);
  const t8 = await txn("2026-04-10", travel, bizCard, 9000);
  await setTransactionBusiness(repos, t8, "none");
  const t9 = await txn("2026-05-20", software, personalCard, 6000);
  await setTransactionBusiness(repos, t9, biz);
  await txn("2026-06-01", bank, uncategorized, 1500);
});
afterEach(() => {
  cleanup();
  t.close();
});

function renderPage(props: Record<string, unknown> = {}, r: Repositories = repos) {
  return render(
    <BusinessReportsPage repos={r} onOpenPage={onOpenPage} asOfDate={asOfDate} {...props} />,
  );
}
const figures = async () => within(await screen.findByLabelText("Profit and loss figures"));

describe("Profit & loss tab", () => {
  it("is the default tab and shows exact cash figures, then accrual figures", async () => {
    renderPage();
    expect(screen.getByRole("tab", { name: "Profit & loss", selected: true })).toBeTruthy();
    const cash = await figures();
    expect(cash.getByText("Income").nextElementSibling?.textContent).toBe("$1,585.00");
    expect(cash.getByText("Expenses").nextElementSibling?.textContent).toBe("$140.00");
    expect(cash.getByText("Profit").nextElementSibling?.textContent).toBe("$1,445.00");
    expect(
      screen.getByText(/Cash basis counts invoice income when the payment is received/),
    ).toBeTruthy();

    await userEvent.selectOptions(screen.getByLabelText("Basis"), "accrual");
    await waitFor(async () =>
      expect((await figures()).getByText("Income").nextElementSibling?.textContent).toBe(
        "$1,485.00",
      ),
    );
    const accrual = await figures();
    expect(accrual.getByText("Profit").nextElementSibling?.textContent).toBe("$1,345.00");
    expect(
      screen.getByText(/Accrual basis counts invoice income when the invoice is issued/),
    ).toBeTruthy();
  });

  it("lists income by source, expenses by category and the twelve months", async () => {
    renderPage();
    const income = await screen.findByRole("table", { name: "Income by source" });
    expect(within(income).getByText("Unapplied deposits")).toBeTruthy();
    const expenses = await screen.findByRole("table", { name: "Expenses by category" });
    const supplies = within(expenses)
      .getByText(/Supplies/)
      .closest("tr") as HTMLElement;
    expect(supplies.textContent).toContain("$80.00");
    const months = await screen.findByRole("table", { name: "Profit and loss by month" });
    expect(within(months).getAllByRole("row")).toHaveLength(13);
    const jan = within(months).getByText("2026-01").closest("tr") as HTMLElement;
    expect(jan.textContent).toContain("$850.00");
  });

  it("gives the chart a text alternative that names its table, and draws it", async () => {
    renderPage();
    const img = await screen.findByRole("img");
    expect(img.getAttribute("aria-label")).toContain('"Profit and loss by month"');
    await waitFor(() => expect(chart.setOption).toHaveBeenCalled());
  });

  it("shows the uncategorized, sales tax and unlinked payment notices", async () => {
    renderPage();
    expect(await screen.findByText(/Uncategorized amounts are included/)).toBeTruthy();
    expect(screen.getByText(/Income includes \$80\.00 of sales tax/)).toBeTruthy();
    expect(screen.getByText(/1 invoice payment totaling \$150\.00 is not linked/)).toBeTruthy();
  });

  it("offers years that only have expenses", async () => {
    const card = await account("Old Card", "LIABILITY", "root_liability");
    const exp = await account("Rent", "EXPENSE", "root_expense");
    await setBusinessAccounts(repos, biz, [
      ...(await repos.businessFinance.listBusinessAccounts(biz)),
      card,
    ]);
    await txn("2024-03-03", exp, card, 5000);
    renderPage();
    await waitFor(() => expect(screen.getByRole("option", { name: "2024" })).toBeTruthy());
  });

  it("explains missing business accounts and links to Business settings", async () => {
    await createBusiness(repos, { name: "Beta" });
    await setBusinessAccounts(repos, biz, []);
    renderPage();
    expect(await screen.findByText(/Expenses need business accounts/)).toBeTruthy();
    expect(screen.getByText(/in the Categories tab/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Open Business settings" }));
    expect(onOpenPage).toHaveBeenCalledWith("business-settings", {
      businessId: biz,
      businessTab: "categories",
    });
  });

  it("does not claim missing accounts when a category rule points to this business", async () => {
    const other = (await createBusiness(repos, { name: "Beta" })).id;
    await setBusinessAccounts(repos, biz, []);
    const supplies = await account("Postage", "EXPENSE", "root_expense");
    // A rule for another business does not count for Alpha.
    await setCategoryBusiness(repos, [{ account_id: supplies, choice: other }]);
    const first = renderPage();
    expect(await screen.findByText(/Expenses need business accounts/)).toBeTruthy();
    first.unmount();
    await setCategoryBusiness(repos, [{ account_id: supplies, choice: biz }]);
    renderPage();
    await figures();
    expect(screen.queryByText(/Expenses need business accounts/)).toBeNull();
  });

  it("shows a plain empty state when there are accounts but no data", async () => {
    const cleanBiz = (await createBusiness(repos, { name: "Gamma" })).id;
    const acct = await account("Gamma Bank", "ASSET", "root_asset");
    await setBusinessAccounts(repos, cleanBiz, [acct]);
    await t.db.execute("DELETE FROM invoice_payments");
    await t.db.execute("DELETE FROM invoices");
    await t.db.execute("DELETE FROM customers");
    await t.db.execute("DELETE FROM businesses WHERE id = ?", [biz]);
    renderPage();
    expect(await screen.findByText("No business activity in 2026")).toBeTruthy();
    expect(screen.queryByText(/Expenses need business accounts/)).toBeNull();
  });
});

describe("Expenses tab", () => {
  async function openExpenses() {
    renderPage();
    await userEvent.click(await screen.findByRole("tab", { name: "Expenses" }));
    return screen.findByRole("table", { name: "Expense transactions" });
  }

  it("lists the transactions with check number and totals", async () => {
    const table = await openExpenses();
    const paper = within(table).getByText("Paper Co").closest("tr") as HTMLElement;
    expect(paper.textContent).toContain("2026-04-02");
    expect(paper.textContent).toContain("$120.00");
    expect(screen.getByText(/Total expenses/).textContent).toContain("$140.00");
    const byCategory = screen.getByRole("table", { name: "Expenses by category" });
    expect(within(byCategory).getByText(/Software/)).toBeTruthy();
    expect(screen.getByRole("table", { name: "Expenses by payee" })).toBeTruthy();
    expect(screen.getByRole("img").getAttribute("aria-label")).toContain('"Expenses by category"');
  });

  it("gives category labels a third of the measured chart width", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const size = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1350);
    try {
      await openExpenses();
      await waitFor(() =>
        expect(chart.setOption.mock.calls.at(-1)?.[0].yAxis.axisLabel?.width).toBe(453),
      );
    } finally {
      size.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("Not business removes the row and updates totals; Undo restores it", async () => {
    await openExpenses();
    await userEvent.click(
      screen.getByRole("button", { name: "Not business: Paper Co 2026-04-02" }),
    );
    await waitFor(() => expect(screen.getByText(/Total expenses/).textContent).toContain("$20.00"));
    expect(screen.queryByRole("button", { name: "Not business: Paper Co 2026-04-02" })).toBeNull();
    expect((await getTransactionBusiness(repos, paperTxn)).override).toBeNull();

    await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(screen.getByText(/Total expenses/).textContent).toContain("$140.00"),
    );
    expect((await getTransactionBusiness(repos, paperTxn)).override).toBeUndefined();
    expect(screen.getByRole("button", { name: "Not business: Paper Co 2026-04-02" })).toBeTruthy();
  });

  it("holds the export buttons from the start of Not business until the fresh figures show, and after a failed save lets go", async () => {
    await openExpenses();
    const csv = () => screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement;
    await waitFor(() => expect(csv().disabled).toBe(false));
    const original = repos.businessFinance.setTransactionOverride.bind(repos.businessFinance);
    repos.businessFinance.setTransactionOverride = (async () => {
      throw new Error("first save failed");
    }) as typeof original;
    await userEvent.click(
      screen.getByRole("button", { name: "Not business: Paper Co 2026-04-02" }),
    );
    expect(await screen.findByText("first save failed")).toBeTruthy();
    expect(csv().disabled).toBe(false);
    repos.businessFinance.setTransactionOverride = original;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    repos.businessFinance.setTransactionOverride = (async (
      ...args: Parameters<typeof original>
    ) => {
      await gate;
      return original(...args);
    }) as typeof original;
    await userEvent.click(
      screen.getByRole("button", { name: "Not business: Paper Co 2026-04-02" }),
    );
    expect(csv().disabled).toBe(true); // while the save is still running
    release();
    await waitFor(() => expect(csv().disabled).toBe(false));
    expect(screen.queryByRole("button", { name: "Not business: Paper Co 2026-04-02" })).toBeNull();

    // A failed save enables the buttons again.
    repos.businessFinance.setTransactionOverride = (async () => {
      throw new Error("save failed");
    }) as typeof original;
    await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    expect(await screen.findByText("save failed")).toBeTruthy();
    expect(csv().disabled).toBe(false);
    repos.businessFinance.setTransactionOverride = original;
  });

  it("lists the two splits of one transaction separately and handles them together", async () => {
    const bank = (await repos.businessFinance.listBusinessAccounts(biz))[0];
    const a = await account("Parts", "EXPENSE", "root_expense");
    const b = await account("Freight", "EXPENSE", "root_expense");
    const payee = (await t.db.execute("INSERT INTO payees (name) VALUES ('Split Co')"))
      .lastInsertId;
    const split = (
      await repos.ledger.insertTransaction({
        date: "2026-07-07",
        payee_id: payee,
        splits: [
          { account_id: a, amount_cents: 3000 },
          { account_id: b, amount_cents: 2000 },
          { account_id: bank, amount_cents: -5000 },
        ],
      })
    ).id;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await openExpenses();
    const name = "Not business: Split Co 2026-07-07";
    expect(screen.getAllByRole("button", { name })).toHaveLength(2);
    await userEvent.click(screen.getAllByRole("button", { name })[0]);
    await waitFor(() => expect(screen.queryAllByRole("button", { name })).toHaveLength(0));
    expect((await getTransactionBusiness(repos, split)).override).toBeNull();
    await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name })).toHaveLength(2));
    const table = screen.getByRole("table", { name: "Expense transactions" });
    const splitRows = within(table)
      .getAllByRole("row")
      .filter((r) => r.textContent?.includes("Split Co"));
    expect(splitRows.map((r) => /Parts|Freight/.exec(r.textContent ?? "")?.[0]).sort()).toEqual([
      "Freight",
      "Parts",
    ]);
    expect(splitRows.map((r) => /\$30\.00|\$20\.00/.exec(r.textContent ?? "")?.[0]).sort()).toEqual(
      ["$20.00", "$30.00"],
    );
    expect((await getTransactionBusiness(repos, split)).override).toBeUndefined();
    // Every row needs its own key, or React keeps a stale copy of one split.
    const keyWarnings = errors.mock.calls.filter((c) => String(c[0]).includes("same key"));
    errors.mockRestore();
    expect(keyWarnings).toHaveLength(0);
  });

  it("a second click before the list reloads does not change what Undo restores", async () => {
    await openExpenses();
    const original = repos.businessFinance.listAttributedSplits.bind(repos.businessFinance);
    vi.spyOn(repos.businessFinance, "listAttributedSplits").mockImplementation(async (...args) => {
      await new Promise((r) => setTimeout(r, 150));
      return original(...args);
    });
    const name = "Not business: Paper Co 2026-04-02";
    await userEvent.click(screen.getByRole("button", { name }));
    await screen.findByRole("button", { name: "Undo" });
    await userEvent.click(screen.getByRole("button", { name }));
    await waitFor(() => expect(screen.queryByRole("button", { name })).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.getByRole("button", { name })).toBeTruthy());
    expect((await getTransactionBusiness(repos, paperTxn)).override).toBeUndefined();
  });

  it("keeps exports held while a second quick save is still running", async () => {
    await openExpenses();
    const csv = () => screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement;
    await waitFor(() => expect(csv().disabled).toBe(false));
    const original = repos.businessFinance.setTransactionOverride.bind(repos.businessFinance);
    let n = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    repos.businessFinance.setTransactionOverride = (async (
      ...args: Parameters<typeof original>
    ) => {
      if (++n === 2) await gate;
      return original(...args);
    }) as typeof original;
    const buttons = screen.getAllByRole("button", { name: /^Not business: / });
    act(() => {
      buttons[0].click();
      buttons[1].click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(n).toBe(2);
    const during = csv().disabled;
    release();
    await waitFor(() =>
      expect(screen.queryAllByRole("button", { name: /^Not business: / }).length).toBe(
        buttons.length - 2,
      ),
    );
    await waitFor(() => expect(csv().disabled).toBe(false));
    expect(during).toBe(true);
  });

  it("keeps exports held when one save fails while another is still running", async () => {
    await openExpenses();
    const csv = () => screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement;
    await waitFor(() => expect(csv().disabled).toBe(false));
    const original = repos.businessFinance.setTransactionOverride.bind(repos.businessFinance);
    let n = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    repos.businessFinance.setTransactionOverride = (async (
      ...args: Parameters<typeof original>
    ) => {
      if (++n === 1) throw new Error("nope");
      await gate;
      return original(...args);
    }) as typeof original;
    const buttons = screen.getAllByRole("button", { name: /^Not business: / });
    act(() => {
      buttons[0].click();
      buttons[1].click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    const during = csv().disabled;
    release();
    await waitFor(() => expect(csv().disabled).toBe(false));
    expect(during).toBe(true);
  });

  it("keeps exports held when the page is shown again during a save", async () => {
    const W = ({ hidden }: { hidden: boolean }) => (
      <div hidden={hidden}>
        <BusinessReportsPage repos={repos} onOpenPage={onOpenPage} asOfDate={asOfDate} />
      </div>
    );
    const view = render(<W hidden={false} />);
    await userEvent.click(await screen.findByRole("tab", { name: "Expenses" }));
    await screen.findByRole("table", { name: "Expense transactions" });
    const csv = () => screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement;
    await waitFor(() => expect(csv().disabled).toBe(false));
    repos.businessFinance.setTransactionOverride = (() => new Promise(() => undefined)) as never;
    act(() => screen.getAllByRole("button", { name: /^Not business: / })[0].click());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(csv().disabled).toBe(true);
    view.rerender(<W hidden={true} />);
    view.rerender(<W hidden={false} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    const shownAgain = csv().disabled;
    await userEvent.click(screen.getByRole("tab", { name: "Tax" }));
    await userEvent.click(screen.getByRole("tab", { name: "Expenses" }));
    await screen.findByRole("table", { name: "Expense transactions" });
    await waitFor(() => expect(csv().disabled).toBe(false)); // recoverable
    expect(shownAgain).toBe(true);
  });
  it("explains missing business accounts", async () => {
    await setBusinessAccounts(repos, biz, []);
    renderPage();
    await userEvent.click(await screen.findByRole("tab", { name: "Expenses" }));
    expect(await screen.findByText(/Expenses need business accounts/)).toBeTruthy();
    expect(screen.getByText(/mark categories as business/)).toBeTruthy();
  });

  it("does not claim missing accounts when a category rule points to this business", async () => {
    await setBusinessAccounts(repos, biz, []);
    const supplies = (await listCategoryBusiness(repos)).find((r) => r.name === "Supplies");
    await setCategoryBusiness(repos, [{ account_id: supplies!.account_id, choice: biz }]);
    renderPage();
    await userEvent.click(await screen.findByRole("tab", { name: "Expenses" }));
    await screen.findByRole("table", { name: "Expenses by category" });
    expect(screen.queryByText(/Expenses need business accounts/)).toBeNull();
  });

  it("changes a category from its row; totals follow and Undo restores them", async () => {
    await openExpenses();
    const select = () =>
      screen.getByRole("combobox", { name: "Business setting for Expenses:Supplies" });
    await userEvent.selectOptions(select(), "Never business");
    await waitFor(() => expect(screen.getByText(/Total expenses/).textContent).toContain("$60.00"));
    expect(screen.getByText("Set Expenses:Supplies to Never business.")).toBeTruthy();
    expect((await listCategoryBusiness(repos)).find((r) => r.name === "Supplies")?.choice).toBe(
      "never",
    );
    await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(screen.getByText(/Total expenses/).textContent).toContain("$140.00"),
    );
    expect((select() as HTMLSelectElement).value).toBe("auto");
  });

  it("gives Uncategorized no setting control and says why each row counts", async () => {
    const table = await openExpenses();
    const categories = screen.getByRole("table", { name: "Expenses by category" });
    const uncategorized = within(categories).queryAllByText(/Uncategorized/);
    for (const cell of uncategorized) {
      expect(within(cell.closest("tr") as HTMLElement).queryByRole("combobox")).toBeNull();
    }
    const paper = within(table).getByText("Paper Co").closest("tr") as HTMLElement;
    expect(paper.textContent).toContain("By account");
    const software = within(table).getByText("Expenses:Software").closest("tr") as HTMLElement;
    expect(software.textContent).toContain("Chosen");
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "Business setting for Expenses:Supplies" }),
      "Always Alpha",
    );
    await waitFor(() =>
      expect(
        (
          within(screen.getByRole("table", { name: "Expense transactions" }))
            .getByText("Paper Co")
            .closest("tr") as HTMLElement
        ).textContent,
      ).toContain("By category"),
    );
  });

  it("moves focus to the next row's setting when a changed row leaves the table", async () => {
    await openExpenses();
    const names = () =>
      screen
        .getAllByRole("combobox", { name: /^Business setting for / })
        .map((el) => el.getAttribute("aria-label"));
    const before = names();
    expect(before.length).toBeGreaterThan(1);
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "Business setting for Expenses:Supplies" }),
      "Never business",
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("combobox", { name: "Business setting for Expenses:Supplies" }),
      ).toBeNull(),
    );
    const next = before[before.indexOf("Business setting for Expenses:Supplies") + 1];
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("aria-label")).toBe(next ?? "By category"),
    );
  });

  it("falls back to the heading when no row follows", async () => {
    // Smallest total, so it is the last row of the category table.
    const tiny = await account("Zeta", "EXPENSE", "root_expense");
    const bank = (await repos.businessFinance.listBusinessAccounts(biz))[0];
    await txn("2026-05-03", tiny, bank, 100);
    await openExpenses();
    const rows = screen.getAllByRole("combobox", { name: /^Business setting for / });
    expect(rows[rows.length - 1].getAttribute("aria-label")).toBe(
      "Business setting for Expenses:Zeta",
    );
    await userEvent.selectOptions(rows[rows.length - 1], "Never business");
    await waitFor(() =>
      expect(
        screen.queryByRole("combobox", { name: "Business setting for Expenses:Zeta" }),
      ).toBeNull(),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("heading", { name: "By category" })),
    );
  });

  it("puts focus back on the row's Select after Undo", async () => {
    await openExpenses();
    const name = "Business setting for Expenses:Supplies";
    await userEvent.selectOptions(screen.getByRole("combobox", { name }), "Never business");
    await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(screen.getByText(/Total expenses/).textContent).toContain("$140.00"),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("combobox", { name })),
    );
  });

  it("falls back to the tab when no expenses are left", async () => {
    // The chosen Software payment would stay in the report whatever its category says.
    const [software] = await t.db.select<{ id: number }>(
      "SELECT id FROM transactions WHERE date = '2026-05-20'",
    );
    await setTransactionBusiness(repos, software.id, "auto");
    await openExpenses();
    // Keep choosing Never business on the first row until no category row is left.
    for (let i = 0; i < 20; i++) {
      const rows = screen.queryAllByRole("combobox", { name: /^Business setting for / });
      if (rows.length === 0) break;
      const count = rows.length;
      await userEvent.selectOptions(rows[0], "Never business");
      await waitFor(() =>
        expect(
          screen.queryAllByRole("combobox", { name: /^Business setting for / }).length,
        ).toBeLessThan(count),
      );
    }
    await waitFor(() =>
      expect(document.activeElement).toBe(document.querySelector(".business-reports__tab")),
    );
  });

  it("shows what an inherited category follows, tied to its Select", async () => {
    const supplies = (await listCategoryBusiness(repos)).find((r) => r.name === "Supplies")!;
    const child = await account("Stamps", "EXPENSE", "root_expense");
    await t.db.execute("UPDATE accounts SET parent_id = ? WHERE id = ?", [
      supplies.account_id,
      child,
    ]);
    const bank = (await repos.businessFinance.listBusinessAccounts(biz))[0];
    await txn("2026-05-02", child, bank, 700);
    await setCategoryBusiness(repos, [{ account_id: supplies.account_id, choice: biz }]);
    await openExpenses();
    const select = screen.getByRole("combobox", {
      name: "Business setting for Expenses:Supplies:Stamps",
    });
    const hint = document.getElementById(select.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toBe("Automatic: follows Supplies (Always Alpha)");
  });

  it("disables the setting on a read-only book with the reason", async () => {
    render(
      <BookReadOnlyContext.Provider value={true}>
        <BusinessReportsPage repos={repos} onOpenPage={onOpenPage} asOfDate={asOfDate} />
      </BookReadOnlyContext.Provider>,
    );
    await userEvent.click(await screen.findByRole("tab", { name: "Expenses" }));
    const select = (await screen.findByRole("combobox", {
      name: "Business setting for Expenses:Supplies",
    })) as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(select.title).toBe("This book is read-only.");
  });

  it("says the whole payment was marked after Not business", async () => {
    await openExpenses();
    await userEvent.click(
      screen.getByRole("button", { name: "Not business: Paper Co 2026-04-02" }),
    );
    expect(await screen.findByText(/The whole payment was marked/)).toBeTruthy();
  });
});

describe("exports", () => {
  it("passes the shown figures to CSV, Excel and PDF on the Profit & loss tab", async () => {
    const csv = vi.fn().mockResolvedValue(undefined);
    const xlsx = vi.fn().mockResolvedValue(undefined);
    const pdf = vi.fn().mockResolvedValue(undefined);
    renderPage({
      exportReportCsvFn: csv,
      exportReportXlsxFn: xlsx,
      exportReportPdfFn: pdf,
      pickSavePath: vi.fn().mockResolvedValue("/out/report"),
    });
    await figures();
    await userEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    await userEvent.click(screen.getByRole("button", { name: "Export XLSX" }));
    await userEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() => expect(pdf).toHaveBeenCalledTimes(1));
    expect(csv.mock.calls[0][1]).toContain("1585.00");
    const xlsxSpec = xlsx.mock.calls[0][1] as {
      sheetName: string;
      rows: Array<{ cells: Array<{ kind: string; value?: string; amountCents?: number }> }>;
    };
    const amountOf = (section: string, line: string) =>
      xlsxSpec.rows.find((r) => r.cells[0].value === section && r.cells[1].value === line)?.cells[2]
        .amountCents;
    expect(xlsxSpec.sheetName).toBe("Profit and loss 2026 Cash");
    expect(amountOf("Income", "Total income")).toBe(158500);
    expect(amountOf("Expense", "Total expenses")).toBe(14000);
    expect(amountOf("Profit", "Profit")).toBe(144500);
    expect(amountOf("Month income", "2026-01")).toBe(85000);
    expect(amountOf("Month profit", "2026-04")).toBe(-12000);
    expect(xlsxSpec.rows[0].cells[1].value).toBe("Year 2026, Cash basis");
    const csvText = csv.mock.calls[0][1] as string;
    expect(csvText).toContain("Year 2026");
    expect(csvText).toContain("Cash basis");
    expect(csvText).toContain("Month income,2026-01,850.00");
    const spec = pdf.mock.calls[0][1];
    const dataRows = spec.tableRows.filter((r: { kind: string }) => r.kind === "data");
    expect(dataRows.find((r: { label: string }) => r.label === "Total income").totalCents).toBe(
      158500,
    );
    expect(dataRows.find((r: { label: string }) => r.label === "Profit").totalCents).toBe(144500);
    expect(spec.tableRows.some((r: { kind: string }) => r.kind === "section")).toBe(true);
    expect(spec.tableRows.some((r: { kind: string }) => r.kind === "note")).toBe(true);
    expect(spec.chartPngBytes).toEqual([0, 0, 0]);
  });

  it("exports the Expenses tab in all three formats, and a failed export shows an error", async () => {
    const csv = vi.fn().mockResolvedValue(undefined);
    const pdf = vi
      .fn()
      .mockRejectedValue({ kind: "write_failed", path: "/out/report", message: "disk full" });
    renderPage({
      exportReportCsvFn: csv,
      exportReportXlsxFn: vi.fn().mockResolvedValue(undefined),
      exportReportPdfFn: pdf,
      pickSavePath: vi.fn().mockResolvedValue("/out/report"),
    });
    await userEvent.click(await screen.findByRole("tab", { name: "Expenses" }));
    await screen.findByRole("table", { name: "Expense transactions" });
    await userEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    expect(csv.mock.calls[0][1]).toContain("Paper Co");
    await userEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    expect(await screen.findByText("Could not write file to /out/report: disk full")).toBeTruthy();
    const rows = pdf.mock.calls[0][1].tableRows as Array<{ label: string; totalCents: number }>;
    expect(rows.find((r) => r.label.includes("Paper Co"))?.totalCents).toBe(12000);
  });

  it("keeps the word check with its number in the PDF label", async () => {
    await t.db.execute("UPDATE transactions SET check_number = '4821' WHERE id = ?", [paperTxn]);
    const pdf = vi.fn().mockResolvedValue(undefined);
    renderPage({ exportReportPdfFn: pdf, pickSavePath: vi.fn().mockResolvedValue("/out/report") });
    await userEvent.click(await screen.findByRole("tab", { name: "Expenses" }));
    await screen.findByRole("table", { name: "Expense transactions" });
    await userEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    const rows = pdf.mock.calls[0][1].tableRows as Array<{ label: string }>;
    expect(rows.some((r) => r.label.includes("check\u00a04821"))).toBe(true);
    expect(rows.some((r) => r.label.includes("check 4821"))).toBe(false);
  });

  it("does nothing when the save dialog is cancelled", async () => {
    const csv = vi.fn();
    renderPage({ exportReportCsvFn: csv, pickSavePath: vi.fn().mockResolvedValue(null) });
    await figures();
    await userEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    expect(csv).not.toHaveBeenCalled();
  });
});

describe("stale responses and the chart wrapper", () => {
  function Probe({ id, load }: { id: string; load: Record<string, Promise<string>> }) {
    const fn = useCallback(() => load[id], [id, load]);
    const { data } = useGuardedLoad(fn);
    return <p>{`value:${data ?? "none"}`}</p>;
  }

  it("never lets a response for an earlier request replace a newer one", async () => {
    let resolveA: (v: string) => void = () => {};
    const load = {
      a: new Promise<string>((r) => (resolveA = r)),
      b: Promise.resolve("B"),
    };
    const view = render(<Probe id="a" load={load} />);
    view.rerender(<Probe id="b" load={load} />);
    await screen.findByText("value:B");
    await act(async () => resolveA("A"));
    expect(screen.getByText("value:B")).toBeTruthy();
  });

  it("draws the export in the light theme on a separate chart, leaving the screen chart alone", async () => {
    const made: Array<{ setOption: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }> =
      [];
    vi.mocked(echarts.init).mockImplementation((() => {
      const c = {
        setOption: vi.fn(),
        dispose: vi.fn(),
        resize: vi.fn(),
        getDataURL: vi.fn(() => "data:image/png;base64,AAAA"),
      };
      made.push(c);
      return c;
    }) as never);
    document.documentElement.setAttribute("data-theme", "dark");
    const ref =
      React.createRef<import("../src/pages/business/reports/BusinessChart").BusinessChartHandle>();
    const make = (theme: "light" | "dark") => ({ title: { text: `t-${theme}` } });
    render(<BusinessChart ref={ref} buildOption={make} label="L." tableName="T" />);
    await waitFor(() => expect(made[0].setOption).toHaveBeenCalled());
    const screenCalls = made[0].setOption.mock.calls.length;
    expect(made[0].setOption.mock.calls[0][0].title.text).toBe("t-dark");
    const bytes = ref.current?.getPngBytes();
    expect(bytes).toEqual([0, 0, 0]);
    expect(made).toHaveLength(2);
    expect(made[1].setOption.mock.calls[0][0].title.text).toBe("t-light");
    expect(made[1].dispose).toHaveBeenCalled();
    expect(made[0].setOption.mock.calls).toHaveLength(screenCalls);
    expect(made[0].dispose).not.toHaveBeenCalled();
    document.documentElement.removeAttribute("data-theme");
    vi.mocked(echarts.init).mockImplementation((() => chart) as never);
  });

  it("redraws on option change and theme change, and disposes on unmount", async () => {
    const make = (tag: string) => (theme: "light" | "dark") => ({
      title: { text: `${tag}-${theme}` },
    });
    const view = render(<BusinessChart buildOption={make("one")} label="L." tableName="T" />);
    await waitFor(() => expect(chart.setOption).toHaveBeenCalledTimes(1));
    expect(chart.setOption.mock.calls[0][0].title.text).toBe("one-light");
    view.rerender(<BusinessChart buildOption={make("two")} label="L." tableName="T" />);
    await waitFor(() => expect(chart.setOption).toHaveBeenCalledTimes(2));
    act(() => document.documentElement.setAttribute("data-theme", "dark"));
    await waitFor(() => expect(chart.setOption.mock.calls.at(-1)?.[0].title.text).toBe("two-dark"));
    document.documentElement.removeAttribute("data-theme");
    view.unmount();
    expect(chart.dispose).toHaveBeenCalled();
  });
});

describe("buildReportPdfSpec", () => {
  it("puts a None note under a section with no rows and no notes", () => {
    const spec = buildReportPdfSpec({
      title: "T",
      periodLabel: "P",
      columnHeaders: ["Line", "Amount"],
      sections: [
        { heading: "Empty", rows: [] },
        { heading: "Noted", notes: ["A note"], rows: [] },
        { heading: "Full", rows: [{ label: "Row", cents: 5 }] },
      ],
    });
    expect(spec.tableRows.map((r) => [r.kind, r.label])).toEqual([
      ["section", "Empty"],
      ["note", "None"],
      ["section", "Noted"],
      ["note", "A note"],
      ["section", "Full"],
      ["data", "Row"],
    ]);
  });
});

describe("shown again", () => {
  it("Profit & loss and Expenses read again with no spinner, then show the new expense", async () => {
    const Wrapped = ({ hidden }: { hidden: boolean }) => (
      <div hidden={hidden}>
        <BusinessReportsPage repos={repos} onOpenPage={onOpenPage} asOfDate={asOfDate} />
      </div>
    );
    const view = render(<Wrapped hidden={false} />);
    const before = await figures();
    await waitFor(() =>
      expect(before.getByText("Expenses").nextElementSibling?.textContent).toBe("$140.00"),
    );
    const [supplies] = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE name = 'Supplies'",
    );
    const [bank] = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE name = 'Operating'",
    );
    view.rerender(<Wrapped hidden={true} />);
    await txn("2026-07-01", supplies.id, bank.id, 1000);
    view.rerender(<Wrapped hidden={false} />);
    expect(screen.queryByText("Loading…")).toBeNull();
    await waitFor(async () =>
      expect((await figures()).getByText("Expenses").nextElementSibling?.textContent).toBe(
        "$150.00",
      ),
    );
    await userEvent.click(screen.getByRole("tab", { name: "Expenses" }));
    const table = await screen.findByRole("table", { name: "Expenses by category" });
    expect(
      (
        within(table)
          .getByText(/Supplies/)
          .closest("tr") as HTMLElement
      ).textContent,
    ).toContain("$90.00");
  });
});
