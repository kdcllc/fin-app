// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  createCreditNote,
  createCustomer,
  createDraft,
  issueInvoice,
  recordManualPayment,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { BusinessReportsPage } from "../src/pages/business/BusinessReportsPage";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;
let beta: Customer;
const onOpenPage = vi.fn();
const asOfDate = new Date(2026, 5, 15);

async function issued(customerId: number, cents: number, issueDate: string) {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customerId,
    lines: [
      { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: cents },
    ],
  });
  return issueInvoice(repos, d.id, { issueDate });
}

function renderPage(props: Record<string, unknown> = {}, r: Repositories = repos) {
  return render(
    <BusinessReportsPage repos={r} onOpenPage={onOpenPage} asOfDate={asOfDate} {...props} />,
  );
}

async function rowOf(tableName: string, text: string): Promise<HTMLElement> {
  const table = await screen.findByRole("table", { name: tableName });
  const cell = await within(table).findByText(text, { exact: false });
  return cell.closest("tr") as HTMLElement;
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  onOpenPage.mockReset();
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
  alpha = await createCustomer(repos, { business_id: biz.id, name: "Alpha Co" });
  beta = await createCustomer(repos, { business_id: biz.id, name: "Beta LLC" });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  t.close();
});

describe("BusinessReportsPage revenue", () => {
  it("shows invoiced and collected by month and credit notes in credited", async () => {
    const inv = await issued(alpha.id, 10000, "2026-01-10");
    await recordManualPayment(repos, inv.id, { amount_cents: 6000, paid_date: "2026-02-05" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 2, 10));
    await createCreditNote(repos, inv.id, { amount_cents: 1000, description: "Discount" });
    vi.useRealTimers();
    renderPage();
    const jan = await rowOf("Revenue", "2026-01");
    const cellText = (tr: HTMLElement) => Array.from(tr.children).map((c) => c.textContent);
    expect(cellText(jan).slice(1)).toEqual(["$100.00", "$0.00", "$100.00", "$0.00"]);
    const feb = await rowOf("Revenue", "2026-02");
    expect(cellText(feb).slice(1)).toEqual(["$0.00", "$0.00", "$0.00", "$60.00"]);
    const mar = await rowOf("Revenue", "2026-03");
    expect(within(mar).getByText("$10.00")).toBeTruthy();
    const total = await rowOf("Revenue", "Total");
    expect(within(total).getByText("$90.00")).toBeTruthy();
  });

  it("stale response cannot overwrite a later group-by request", async () => {
    await issued(alpha.id, 10000, "2026-01-10");
    const resolvers: Array<() => void> = [];
    const original = repos.businessReports.listPaymentsByMonth.bind(repos.businessReports);
    let calls = 0;
    const slow = {
      ...repos,
      businessReports: {
        ...repos.businessReports,
        listPaymentsByMonth: (...args: Parameters<typeof original>) => {
          calls += 1;
          if (calls === 1) return Promise.resolve([]);
          if (calls === 2) {
            return new Promise<Awaited<ReturnType<typeof original>>>((resolve) => {
              resolvers.push(() => void original(...args).then(resolve));
            });
          }
          return original(...args);
        },
      },
    } as Repositories;
    renderPage({}, slow);
    await rowOf("Revenue", "2026-01");
    const user = userEvent.setup();
    // Request 2 (customer grouping) is held; request 3 (month grouping again) completes first.
    await user.selectOptions(screen.getByLabelText("Group by"), "customer");
    await waitFor(() => expect(resolvers.length).toBe(1));
    await user.selectOptions(screen.getByLabelText("Group by"), "month");
    await screen.findByRole("columnheader", { name: "Month" });
    await act(async () => {
      resolvers[0]();
      await Promise.resolve();
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("columnheader", { name: "Customer" })).toBeNull();
    expect(screen.getByRole("columnheader", { name: "Month" })).toBeTruthy();
    expect(
      within(screen.getByRole("table", { name: "Revenue" })).queryByText("Alpha Co"),
    ).toBeNull();
  });

  it("group by customer recomputes the rows", async () => {
    await issued(alpha.id, 10000, "2026-01-10");
    await issued(beta.id, 5000, "2026-02-10");
    renderPage();
    await rowOf("Revenue", "2026-01");
    await userEvent.selectOptions(screen.getByLabelText("Group by"), "customer");
    const a = await rowOf("Revenue", "Alpha Co");
    expect(within(a).getAllByText("$100.00").length).toBe(2);
    await rowOf("Revenue", "Beta LLC");
  });
});

describe("BusinessReportsPage 1099", () => {
  async function openTab() {
    const inv = await issued(alpha.id, 100000, "2026-01-10");
    await recordManualPayment(repos, inv.id, { amount_cents: 50000, paid_date: "2026-02-05" });
    renderPage();
    await userEvent.click(await screen.findByRole("tab", { name: "1099" }));
    return screen.findByLabelText("Reported 1099 amount for Alpha Co");
  }

  it("persists dollars as cents and shows Mismatch after reload", async () => {
    const input = await openTab();
    await userEvent.type(input, "600.00");
    await userEvent.tab();
    await screen.findByText("Saved 1099 amount for Alpha Co.");
    const rows = await t.db.select<{ reported_cents: number }>(
      "SELECT reported_cents FROM customer_1099",
    );
    expect(rows[0].reported_cents).toBe(60000);
    const row = await rowOf("1099 reconciliation", "Alpha Co");
    expect(within(row).getByText(/Mismatch/)).toBeTruthy();
    expect(within(row).getByText(/\$100\.00/)).toBeTruthy();
  });

  it("shows the saved notice only after the reload commits", async () => {
    const inv = await issued(alpha.id, 100000, "2026-01-10");
    await recordManualPayment(repos, inv.id, { amount_cents: 50000, paid_date: "2026-02-05" });
    let release: (() => void) | null = null;
    let gate: Promise<void> | null = null;
    const original = repos.businessReports.listCollectedByCustomer.bind(repos.businessReports);
    const gated = {
      ...repos,
      businessReports: {
        ...repos.businessReports,
        listCollectedByCustomer: async (...args: Parameters<typeof original>) => {
          if (gate !== null) await gate;
          return original(...args);
        },
      },
    } as Repositories;
    renderPage({}, gated);
    await userEvent.click(await screen.findByRole("tab", { name: "1099" }));
    const input = await screen.findByLabelText("Reported 1099 amount for Alpha Co");
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await userEvent.type(input, "600.00");
    await userEvent.tab();
    await waitFor(async () => {
      const rows = await t.db.select("SELECT * FROM customer_1099");
      expect(rows.length).toBe(1);
    });
    expect(screen.queryByText("Saved 1099 amount for Alpha Co.")).toBeNull();
    await act(async () => {
      release?.();
    });
    await screen.findByText("Saved 1099 amount for Alpha Co.");
  });

  it("rejects text and negative amounts without saving", async () => {
    const input = await openTab();
    await userEvent.type(input, "abc");
    await userEvent.tab();
    await screen.findByText(/non-negative amount/);
    await userEvent.clear(input);
    await userEvent.type(input, "-5");
    await userEvent.tab();
    await screen.findByText(/non-negative amount/);
    const rows = await t.db.select("SELECT * FROM customer_1099");
    expect(rows.length).toBe(0);
  });
});

describe("BusinessReportsPage year-end", () => {
  it("total equals the sum of rows and the revenue collected total", async () => {
    const a = await issued(alpha.id, 10000, "2026-01-10");
    const b = await issued(beta.id, 8000, "2026-01-12");
    await recordManualPayment(repos, a.id, { amount_cents: 7000, paid_date: "2026-02-05" });
    await recordManualPayment(repos, b.id, { amount_cents: 3000, paid_date: "2026-03-05" });
    renderPage();
    const revenueTotal = await rowOf("Revenue", "Total");
    expect(within(revenueTotal).getAllByText("$100.00").length).toBe(1);
    await userEvent.click(screen.getByRole("tab", { name: "Year-End Income" }));
    await rowOf("Year-end income", "Alpha Co");
    expect(await screen.findByText(/Total collected/)).toBeTruthy();
    expect(screen.getByText(/Total collected/).textContent).toContain("$100.00");
    const alphaRow = await rowOf("Year-end income", "Alpha Co");
    expect(within(alphaRow).getByText("$70.00")).toBeTruthy();
    const betaRow = await rowOf("Year-end income", "Beta LLC");
    expect(within(betaRow).getByText("$30.00")).toBeTruthy();
  });
});

describe("BusinessReportsPage tracker", () => {
  it("exports the table once, and cancel invokes nothing", async () => {
    const a = await issued(alpha.id, 10000, "2026-01-10");
    const b = await issued(beta.id, 5000, "2026-01-11");
    await recordManualPayment(repos, a.id, { amount_cents: 10000, paid_date: "2026-02-01" });
    await recordManualPayment(repos, b.id, { amount_cents: 5000, paid_date: "2026-02-01" });
    const xlsx = vi.fn().mockResolvedValue(undefined);
    const pick = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("/tmp/out.xlsx");
    renderPage({ exportReportXlsxFn: xlsx, pickSavePath: pick });
    await userEvent.click(await screen.findByRole("tab", { name: "Tracker export" }));
    const button = await screen.findByRole("button", { name: "Export XLSX" });
    await userEvent.click(button);
    await waitFor(() => expect(pick).toHaveBeenCalledTimes(1));
    expect(xlsx).not.toHaveBeenCalled();
    await userEvent.click(button);
    await waitFor(() => expect(xlsx).toHaveBeenCalledTimes(1));
    const spec = xlsx.mock.calls[0][1] as {
      rows: { cells: { kind: string; amountCents?: number; value?: string }[] }[];
    };
    const data = spec.rows.slice(0, -3);
    expect(data.length).toBe(2);
    expect(data[0].cells[4]).toEqual({ kind: "text", value: "" });
    expect(data[1].cells[4]).toEqual({ kind: "cents", amountCents: 15000 });
    const labels = spec.rows.map((r) => r.cells[0].value);
    expect(labels).toContain("Year total");
    expect(labels).toContain("Unpaid total");
  });
});

describe("BusinessReportsPage export error", () => {
  it("shows an alert and no success text when the export rejects", async () => {
    await issued(alpha.id, 10000, "2026-01-10");
    const csv = vi
      .fn()
      .mockRejectedValue({ kind: "write_failed", path: "/x.csv", message: "disk full" });
    renderPage({ exportReportCsvFn: csv, pickSavePath: vi.fn().mockResolvedValue("/x.csv") });
    await userEvent.click(await screen.findByRole("button", { name: "Export CSV" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("disk full");
    expect(screen.queryByText(/^Exported/)).toBeNull();
  });
});
