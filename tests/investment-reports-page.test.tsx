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

  it("does not loop renders while switching tabs", async () => {
    const user = userEvent.setup();
    renderPage();
    for (const name of ["Net worth", "Allocation", "Performance", "Capital gains"]) {
      await user.click(screen.getByRole("tab", { name }));
    }
    await screen.findByRole("combobox", { name: "Tax year" });
    const text = errors.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(text).not.toContain("Maximum update depth");
  });
});
