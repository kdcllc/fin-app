// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  addHolding,
  allocation,
  capitalGains,
  capitalGainsCsv,
  createBrokerageAccount,
  localToday,
  netWorth,
  performance,
  recordBuy,
  recordCashTransfer,
  recordSell,
} from "../src/core";
import { InvestmentReportsPage } from "../src/modules/investments/InvestmentReportsPage";
import {
  allocationCsv,
  formatBp,
  netWorthCsv,
  performanceCsv,
  rateText,
} from "../src/modules/investments/investment-reports-helpers";
import { sidebarGroups } from "../src/shell/page-registry";
import { formatCents } from "../src/ui-format";
import { openTestDb, type TestDb } from "./support/test-db";

// Invented brokerage, security, dates and amounts only (CLAUDE.md rule 6).

vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));

const SH = 1_000_000;
let t: TestDb;
let errors: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  t = openTestDb({ newBook: true, modules: ["investments"] });
  const b = await createBrokerageAccount(t.repos, { name: "Sample Brokerage", kind: "brokerage" });
  const c = await t.repos.commodities.create({ kind: "stock", name: "AAA Inc", symbol: "AAA" });
  const h = await addHolding(t.repos, b.account.id, c.id);
  const root = (await t.repos.ledger.getSystemAccount("root_asset"))!;
  const chk = await t.repos.ledger.insertAccount({
    name: "Sample Checking",
    type: "ASSET",
    parent_id: root.id,
  });
  await recordCashTransfer(t.repos, {
    date: "2025-01-02",
    investmentAccountId: b.account.id,
    counterAccountId: chk.id,
    amount_cents: 100_000,
  });
  await recordBuy(t.repos, {
    holdingAccountId: h.id,
    date: "2025-01-02",
    quantity: 10 * SH,
    costCents: 80_000,
  });
  await t.repos.prices.upsert({
    commodity_id: c.id,
    date: "2026-01-02",
    price: 100 * SH,
    source: "manual",
  });
  await recordSell(t.repos, {
    holdingAccountId: h.id,
    date: "2026-03-01",
    quantity: 5 * SH,
    proceedsCents: 50_000,
  });
});
afterEach(() => {
  cleanup();
  t.close();
  errors.mockRestore();
});

function renderPage() {
  const exportCsvFn = vi.fn(async () => undefined);
  const pickSavePath = vi.fn(async (name: string) => `/tmp/${name}`);
  render(
    <InvestmentReportsPage
      repos={t.repos}
      params={null}
      onOpenPage={vi.fn()}
      onModuleChanged={vi.fn()}
      pickSavePath={pickSavePath}
      exportCsvFn={exportCsvFn}
    />,
  );
  return { exportCsvFn, pickSavePath };
}

describe("Investment reports page", () => {
  it("lists the four tabs and shows capital gains from core, exporting its CSV", async () => {
    const user = userEvent.setup();
    const { exportCsvFn } = renderPage();
    for (const name of ["Capital gains", "Net worth", "Allocation", "Performance"]) {
      expect(screen.getByRole("tab", { name })).toBeTruthy();
    }
    const report = await capitalGains(t.repos, { taxYear: 2026 });
    expect(report.totals.long_cents).toBe(10_000);
    const longTable = await screen.findByRole("table", { name: "Long-term" });
    expect(within(longTable).getByText(formatCents(10_000))).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Tax year" })).toHaveProperty("value", "2026");
    await user.click(screen.getAllByRole("button", { name: "Export CSV" })[0]);
    await waitFor(() => expect(exportCsvFn).toHaveBeenCalledTimes(1));
    expect(exportCsvFn).toHaveBeenCalledWith(
      "/tmp/capital-gains-2026.csv",
      capitalGainsCsv(report),
    );
  });

  it("net worth: one row per month, flags a price that is not current, exports CSV", async () => {
    const user = userEvent.setup();
    const { exportCsvFn } = renderPage();
    await user.click(screen.getByRole("tab", { name: "Net worth" }));
    const core = await netWorth(t.repos, { months: 24 });
    const table = await screen.findByRole("table", { name: "Net worth by month" });
    expect(within(table).getAllByRole("row")).toHaveLength(core.points.length + 1);
    expect(within(table).getAllByText("Prices not current").length).toBeGreaterThan(0);
    await user.click(screen.getByRole("button", { name: "Export CSV" }));
    await waitFor(() => expect(exportCsvFn).toHaveBeenCalledTimes(1));
    expect(exportCsvFn).toHaveBeenCalledWith("/tmp/net-worth.csv", netWorthCsv(core));
    await user.selectOptions(screen.getByRole("combobox", { name: "Months" }), "12");
    await waitFor(() =>
      expect(
        within(screen.getByRole("table", { name: "Net worth by month" })).getAllByRole("row"),
      ).toHaveLength((core.points.length > 12 ? 12 : core.points.length) + 1),
    );
  });

  it("allocation: both tables with percents and the price flag", async () => {
    const user = userEvent.setup();
    const { exportCsvFn } = renderPage();
    await user.click(screen.getByRole("tab", { name: "Allocation" }));
    const core = await allocation(t.repos, { date: localToday() });
    const byType = await screen.findByRole("table", { name: "By asset type" });
    for (const s of core.byAssetType) {
      expect(within(byType).getAllByText(formatBp(s.percent_bp)).length).toBeGreaterThan(0);
    }
    expect(screen.getByRole("table", { name: "By tax treatment" })).toBeTruthy();
    expect(screen.getByText(/AAA: price from 2026-01-02/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Export CSV" }));
    await waitFor(() => expect(exportCsvFn).toHaveBeenCalledTimes(1));
    expect(exportCsvFn).toHaveBeenCalledWith(
      `/tmp/allocation-${localToday()}.csv`,
      allocationCsv(core),
    );
  });

  it("performance: the rate to 2 decimals or a reason, per brokerage and overall", async () => {
    const user = userEvent.setup();
    const { exportCsvFn } = renderPage();
    await user.click(screen.getByRole("tab", { name: "Performance" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Period" }), "all");
    const core = await performance(t.repos, { period: "all" });
    const table = await screen.findByRole("table", { name: "Performance by brokerage" });
    expect(within(table).getByText("All brokerages")).toBeTruthy();
    expect(within(table).getByText("Sample Brokerage")).toBeTruthy();
    for (const row of core.rows) {
      expect(within(table).getAllByText(rateText(row.xirr, row.reason)).length).toBeGreaterThan(0);
    }
    expect(
      within(table).getAllByText(/^-?\d+\.\d{2}%$|No rate|Under 30 days|No activity/).length,
    ).toBe(core.rows.length);
    await user.click(screen.getByRole("button", { name: "Export CSV" }));
    await waitFor(() => expect(exportCsvFn).toHaveBeenCalledTimes(1));
    const names = new Map(
      (await t.repos.ledger.listAccounts()).map((a) => [a.id, a.name] as const),
    );
    expect(exportCsvFn).toHaveBeenCalledWith(
      "/tmp/performance-all.csv",
      performanceCsv(core, names),
    );
  });

  it("is not in the sidebar when the module is not installed", () => {
    const ids = sidebarGroups().flatMap((g) => g.pages.map((p) => p.id));
    expect(ids).not.toContain("investments-reports");
    const active = sidebarGroups(new Set(["investments"])).flatMap((g) => g.pages.map((p) => p.id));
    expect(active).toContain("investments-reports");
  });

  it("does not loop renders while switching tabs: the reads stay at a few per visit", async () => {
    const user = userEvent.setup();
    const balanceReads = vi.spyOn(t.repos.investmentReports, "accountBalancesAt");
    renderPage();
    for (const name of ["Net worth", "Allocation", "Performance", "Capital gains"]) {
      await user.click(screen.getByRole("tab", { name }));
    }
    await screen.findByRole("combobox", { name: "Tax year" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const settled = balanceReads.mock.calls.length;
    // The net worth tab reads the balances once per visit and the others a few times, never once
    // per render.
    expect(settled).toBeGreaterThan(0);
    expect(settled).toBeLessThanOrEqual(6);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(balanceReads.mock.calls.length).toBe(settled);
    const text = errors.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(text).not.toContain("Maximum update depth");
  });

  it("net worth: the money cells show each point's assets, liabilities and net worth", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole("tab", { name: "Net worth" }));
    const core = await netWorth(t.repos, { months: 24 });
    const table = await screen.findByRole("table", { name: "Net worth by month" });
    const last = core.points[core.points.length - 1];
    const row = within(table)
      .getAllByRole("row")
      .find((r) => within(r).queryByText(last.date) !== null) as HTMLElement;
    const cells = within(row)
      .getAllByRole("cell")
      .map((c) => c.textContent);
    expect(cells[1]).toBe(formatCents(last.assets_cents));
    expect(cells[2]).toBe(formatCents(last.liabilities_cents));
    expect(cells[3]).toBe(formatCents(last.net_cents));
    expect(last.assets_cents).toBeGreaterThan(0);
  });

  it("shows an error state, not an empty report, when a report cannot be read", async () => {
    const user = userEvent.setup();
    vi.spyOn(t.repos.investmentReports, "accountBalancesAt").mockRejectedValue(
      new Error("Invented balance failure"),
    );
    renderPage();
    await user.click(screen.getByRole("tab", { name: "Net worth" }));
    const alert = await screen.findByText(/Invented balance failure/);
    expect(alert).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Net worth by month" })).toBeNull();
    expect((screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});

describe("rateText (IR-F10)", () => {
  it("says a rate to two decimals and adds the multiple-rates warning after it", () => {
    expect(rateText(0.1234)).toBe("12.34%");
    expect(rateText(0.1234, undefined, "multiple_rates_possible")).toBe(
      "12.34% (Other rates may also fit these cash flows)",
    );
  });

  it("maps no_sign_change and did_not_converge to plain words, never the raw code", () => {
    const oneWay = rateText(null, "no_sign_change");
    const stuck = rateText(null, "did_not_converge");
    expect(oneWay).toBe("No rate: the money only went one way");
    expect(stuck).toBe("No rate: the calculation did not settle on an answer");
    expect(`${oneWay} ${stuck}`).not.toMatch(/_/);
    expect(rateText(null, "did_not_converge", "multiple_rates_possible")).toContain(
      "Other rates may also fit",
    );
  });

  it("keeps the older reasons", () => {
    expect(rateText(null, "under 30 days")).toBe("Under 30 days from the first flow: no rate");
    expect(rateText(null, "no activity")).toBe("No activity in this period");
    expect(rateText(null)).toBe("No rate");
  });

  it("the performance CSV carries the same text", () => {
    const csv = performanceCsv(
      {
        period: "all",
        start: "2024-01-01",
        end: "2025-01-01",
        rows: [
          {
            scope: "all",
            period: "all",
            start_value_cents: 0,
            end_value_cents: 100,
            net_flows_cents: 0,
            xirr: null,
            reason: "did_not_converge",
            note: "multiple_rates_possible",
          },
        ],
      } as unknown as Parameters<typeof performanceCsv>[0],
      new Map(),
    );
    expect(csv).toContain("did not settle");
    expect(csv).toContain("Other rates may also fit");
    expect(csv).not.toContain("did_not_converge");
  });
});
