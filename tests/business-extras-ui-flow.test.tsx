// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  addDaysIso,
  createBusiness,
  createCustomer,
  createDraft,
  createRecurringSchedule,
  createTimeEntry,
  getEstimateDetail,
  getInvoiceDetail,
  insertImportedInvoice,
  issueInvoice,
  lastReminderByInvoice,
  listEstimates,
  listInvoices,
  listReminders,
  listTimeEntries,
  recordManualPayment,
  reconcile1099,
  suggestLateFees,
  updateBusiness,
  type Business,
  type Customer,
  type Repositories,
  type TrackerCell,
  type TrackerWorkbook,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { BusinessReportsPage } from "../src/modules/business/pages/BusinessReportsPage";
import { EstimatesPage } from "../src/modules/business/pages/EstimatesPage";
import { InvoiceXlsxImportWizard } from "../src/modules/business/pages/InvoiceXlsxImportWizard";
import { InvoicesPage } from "../src/modules/business/pages/InvoicesPage";
import { InvoicesWithTabs } from "./support/invoice-tabs";
import { ReceivablesPage } from "../src/modules/business/pages/ReceivablesPage";
import { TimeLogPage } from "../src/modules/business/pages/TimeLogPage";

// The page opens on Profit & loss, which draws a chart; jsdom has no canvas.
vi.mock("echarts", () => ({
  init: () => ({ setOption: () => {}, dispose: () => {}, resize: () => {}, getDataURL: () => "" }),
}));

/**
 * Multi-page walks for the business-invoicing extras: the REAL pages mounted over an in-memory
 * test database. Only the Tauri bridges (archive/attach/read-workbook, dialog, opener) are
 * mocked. The clock is pinned (Date only, built from local components) so every walk is
 * independent of the machine date and timezone.
 */

const bridge = vi.hoisted(() => ({
  archiveEstimateDocuments: vi.fn(),
  archiveInvoiceDocuments: vi.fn(),
  archiveStatementPdf: vi.fn(),
  attachInvoiceFile: vi.fn(),
  readTrackerWorkbook: vi.fn(),
}));
const dialog = vi.hoisted(() => ({ open: vi.fn() }));
const opener = vi.hoisted(() => ({
  openUrl: vi.fn<(url: string) => Promise<void>>(async () => {}),
  revealItemInDir: vi.fn<(path: string) => Promise<void>>(async () => {}),
}));

vi.mock("../src/modules/business/invoice-files", () => bridge);
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
vi.mock("@tauri-apps/plugin-opener", () => opener);
vi.mock("../src/modules/business/pages/TrackerImportWizard", () => ({
  TrackerImportWizard: () => null,
}));

const TODAY = "2026-12-15";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;

function item(description: string, cents: number) {
  return {
    kind: "item" as const,
    description,
    quantity_milli: 1000,
    unit_price_cents: cents,
    taxable: false,
  };
}

async function issued(cents: number, issueDate: string, customerId = alpha.id) {
  const draft = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customerId,
    lines: [item("Work", cents)],
  });
  return issueInvoice(repos, draft.id, { issueDate });
}

const iso = (offsetFromToday: number) => addDaysIso(TODAY, offsetFromToday);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 15, 12, 0, 0));
  for (const fn of Object.values(bridge)) fn.mockReset();
  dialog.open.mockReset();
  opener.openUrl.mockReset();
  opener.openUrl.mockResolvedValue(undefined);
  opener.revealItemInDir.mockReset();
  opener.revealItemInDir.mockResolvedValue(undefined);
  t = openTestDb({ newBook: true, modules: ["business"] });
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
  alpha = await createCustomer(repos, {
    business_id: biz.id,
    name: "Alpha Co",
    default_rate_cents: 10000,
    billing_emails: "ap@alpha.test",
  });
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

// ------------------------------------------------------------------ estimates

describe("estimate walk: create, send, convert, open the invoice", () => {
  it("takes an estimate from the editor to an invoice draft", async () => {
    const user = userEvent.setup();
    const onOpenPage = vi.fn();
    render(<EstimatesPage repos={repos} onOpenPage={onOpenPage} />);

    // create
    await user.click(await screen.findByRole("button", { name: "New estimate" }));
    await screen.findByRole("form", { name: "Estimate editor" });
    await user.selectOptions(await screen.findByLabelText(/^Customer/), String(alpha.id));
    await user.click(screen.getByRole("button", { name: "Add line" }));
    await user.type(screen.getByLabelText("Line 1 description"), "Survey");
    await user.clear(screen.getByLabelText("Line 1 quantity"));
    await user.type(screen.getByLabelText("Line 1 quantity"), "7.5");
    await user.type(screen.getByLabelText("Line 1 unit price"), "12.34");
    await user.click(screen.getByRole("button", { name: "Save estimate" }));
    await screen.findByRole("region", { name: "Estimate detail" });

    const [stored] = await listEstimates(repos, { business_id: biz.id }, TODAY);
    expect(stored).toMatchObject({ status: "draft", number: "Q-20260001", total_cents: 9255 });
    expect(stored.issue_date).toBe(TODAY);

    // send: opens the mailto, then the estimate is sent
    await user.click(screen.getByRole("button", { name: "Send" }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    expect(await screen.findByText(/Attach the generated PDF manually/)).toBeTruthy();
    expect(opener.openUrl).toHaveBeenCalledTimes(1);
    expect(decodeURIComponent(opener.openUrl.mock.calls[0][0])).toContain("Q-20260001");
    expect((await getEstimateDetail(repos, stored.id, TODAY))!.status).toBe("sent");

    // convert: a draft invoice with the same line and total, estimate accepted and linked
    await user.click(await screen.findByRole("button", { name: "Convert to invoice" }));
    expect(await screen.findByText(/Converted to invoice/)).toBeTruthy();
    const invoices = await listInvoices(repos, { business_id: biz.id });
    expect(invoices).toHaveLength(1);
    expect(invoices[0]).toMatchObject({ status: "draft", total_cents: 9255 });
    const after = (await getEstimateDetail(repos, stored.id, TODAY))!;
    expect(after).toMatchObject({ status: "accepted", converted_invoice_id: invoices[0].id });
    const invoice = (await getInvoiceDetail(repos, invoices[0].id))!;
    expect(invoice.lines.map((l) => [l.description, l.quantity_milli, l.unit_price_cents])).toEqual(
      [["Survey", 7500, 1234]],
    );

    // open the invoice
    await user.click(screen.getByRole("button", { name: "Open invoice" }));
    expect(onOpenPage).toHaveBeenCalledWith("invoices", { invoiceId: invoices[0].id });
  });
});

// ------------------------------------------------------------------ invoices page

describe("invoices page walk: recurring drafts, drafts first, remind", () => {
  it("generates the elapsed drafts, lists them before issued rows, and records a reminder", async () => {
    const user = userEvent.setup();
    const source = await issued(10000, "2026-11-24");
    await createRecurringSchedule(repos, {
      source_invoice_id: source.id,
      frequency: "weekly",
      next_run_date: "2026-12-01",
    });
    const overdue = await issued(25000, "2026-11-14"); // due 2026-12-14: one day overdue
    await issued(5000, "2026-12-10"); // sorts between drafts unless drafts-first is applied

    render(<InvoicesWithTabs repos={repos} />);
    expect(await screen.findByText("Generated 3 recurring drafts")).toBeTruthy();

    // db: three unnumbered drafts, one per elapsed week (12-01, 12-08, 12-15)
    const drafts = await listInvoices(repos, { business_id: biz.id, statuses: ["draft"] });
    expect(drafts).toHaveLength(3);
    expect(drafts.every((d) => d.number === null && d.recurring_schedule_id !== null)).toBe(true);
    expect(drafts.map((d) => d.issue_date).sort()).toEqual(["2026-12-01", "2026-12-08", TODAY]);

    // rendered: drafts first, then the issued rows
    const table = await screen.findByRole("table", { name: "Invoices" });
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(7));
    const statuses = within(table)
      .getAllByRole("row")
      .slice(1)
      .map((r) => r.querySelector("[data-status]")?.getAttribute("data-status"));
    expect(statuses.slice(0, 3)).toEqual(["draft", "draft", "draft"]);
    expect(statuses.slice(3).every((s) => s !== "draft")).toBe(true);

    // remind the overdue invoice from its detail
    await user.click(within(table).getByText(overdue.number as string));
    await screen.findByRole("region", { name: "Invoice detail" });
    await user.click(screen.getByRole("button", { name: "Send reminder" }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    expect(await screen.findByText(/Reminder email opened/)).toBeTruthy();
    expect(decodeURIComponent(opener.openUrl.mock.calls[0][0])).toContain("1 days overdue");
    const reminders = await listReminders(repos, overdue.id);
    expect(reminders.map((r) => r.reminded_at)).toEqual([TODAY]);
    expect(await screen.findByText(`Last reminded ${TODAY}`)).toBeTruthy();
  });
});

// ------------------------------------------------------------------ time log

describe("time log walk: log, bill, the draft appears on the invoices page", () => {
  it("bills unbilled time into a draft that the invoices page lists", async () => {
    const user = userEvent.setup();
    await createTimeEntry(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      work_date: "2026-12-02",
      hours_milli: 2000,
      description: "Workshop",
      rate_cents: 12500,
    });
    const onOpenPage = vi.fn();
    const { unmount } = render(<TimeLogPage repos={repos} onOpenPage={onOpenPage} />);

    // log one more entry through the form
    await screen.findByText("Workshop");
    await user.selectOptions(screen.getByLabelText(/^Customer/), String(alpha.id));
    fireEvent.change(screen.getByRole("textbox", { name: "Work date" }), {
      target: { value: "2026-12-03" },
    });
    await user.clear(screen.getByLabelText(/^Hours/));
    await user.type(screen.getByLabelText(/^Hours/), "1.5");
    await user.clear(screen.getByLabelText(/^Description/));
    await user.type(screen.getByLabelText(/^Description/), "Follow-up");
    await user.click(screen.getByRole("button", { name: "Add entry" }));
    await screen.findByText("Follow-up");
    expect(
      (await listTimeEntries(repos, { business_id: biz.id })).map((e) => e.hours_milli),
    ).toEqual([2000, 1500]);

    // bill
    await user.click(screen.getByRole("button", { name: "Bill unbilled time" }));
    const dlg = await screen.findByRole("dialog", { name: "Bill unbilled time" });
    await user.selectOptions(within(dlg).getByLabelText("Bill customer"), String(alpha.id));
    await user.click(within(dlg).getByRole("button", { name: "Confirm billing" }));
    expect(await screen.findByText("Created draft with 2 lines")).toBeTruthy();

    const entries = await listTimeEntries(repos, { business_id: biz.id });
    const invoiceId = entries[0].invoice_id as number;
    expect(entries.every((e) => e.invoice_id === invoiceId)).toBe(true);
    const detail = (await getInvoiceDetail(repos, invoiceId))!;
    expect(detail.status).toBe("draft");
    // 2h x $125.00 + 1.5h x $100.00 (customer default rate)
    expect(detail.lines.map((l) => l.amount_cents)).toEqual([25000, 15000]);
    expect(detail.total_cents).toBe(40000);
    await user.click(screen.getByRole("button", { name: "Open invoice" }));
    expect(onOpenPage).toHaveBeenCalledWith("invoices", { invoiceId });
    unmount();

    // the invoice appears on the invoices page
    render(<InvoicesPage repos={repos} onOpenPage={vi.fn()} />);
    const table = await screen.findByRole("table", { name: "Invoices" });
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(2));
    const row = within(table).getAllByRole("row")[1];
    expect(row.querySelector("[data-status]")?.getAttribute("data-status")).toBe("draft");
    expect(row.textContent).toContain("$400.00");
  });
});

// ------------------------------------------------------------------ receivables

describe("receivables walk: remind, late fee, statement", () => {
  it("reminds an overdue invoice, creates its late-fee invoice and archives a statement", async () => {
    const user = userEvent.setup();
    await updateBusiness(repos, biz.id, {
      late_fee_kind: "flat",
      late_fee_value: 2500,
      late_fee_after_days: 10,
    });
    const inv = await issued(10000, iso(-40)); // due iso(-10): 10 days overdue, on the boundary
    const number = inv.number as string;

    render(<ReceivablesPage repos={repos} onOpenPage={vi.fn()} />);

    // remind
    const overdueTable = await screen.findByRole("table", { name: "Overdue invoices" });
    const row = (
      await within(overdueTable).findByRole("button", { name: `Remind ${number}` })
    ).closest("tr") as HTMLElement;
    expect(within(row).getByText("Never")).toBeTruthy();
    await user.click(within(row).getByRole("button", { name: `Remind ${number}` }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    await screen.findByText(`Reminder email opened for ${number}.`);
    expect(opener.openUrl).toHaveBeenCalledTimes(1);
    expect(decodeURIComponent(opener.openUrl.mock.calls[0][0])).toContain("10 days");
    expect((await lastReminderByInvoice(repos, [inv.id])).get(inv.id)?.reminded_at).toBe(TODAY);

    // late fee: the suggestion is listed, created, and then gone
    expect((await suggestLateFees(repos, biz.id, TODAY)).map((s) => s.invoice_id)).toEqual([
      inv.id,
    ]);
    const feeTable = await screen.findByRole("table", { name: "Suggested late fees" });
    expect(within(feeTable).getByText("$25.00")).toBeTruthy();
    await user.click(
      within(feeTable).getByRole("button", { name: `Create fee invoice for ${number}` }),
    );
    await screen.findByText(/Created late-fee invoice /);
    await waitFor(() =>
      expect(screen.queryByRole("table", { name: "Suggested late fees" })).toBeNull(),
    );
    const fees = (await listInvoices(repos, { business_id: biz.id })).filter(
      (i) => i.late_fee_for_invoice_id === inv.id,
    );
    expect(fees).toHaveLength(1);
    expect(fees[0]).toMatchObject({ status: "sent", total_cents: 2500 });
    expect(await suggestLateFees(repos, biz.id, TODAY)).toEqual([]);

    // statement: the archived spec totals the open balances (invoice + its fee invoice)
    bridge.archiveStatementPdf.mockResolvedValue({
      kind: "pdf",
      archivedPath: "/archive/statement.pdf",
      sha256: "x",
      version: 1,
      deduplicated: false,
      specSha256: "s",
    });
    await user.click(await screen.findByRole("button", { name: "Statement for Alpha Co" }));
    await screen.findByText("Statement archived: /archive/statement.pdf");
    const input = bridge.archiveStatementPdf.mock.calls[0][0];
    expect(input.spec.totalDueCents).toBe(12500);
    expect(input.customerLabel).toBe("Alpha Co");
    expect(input.year).toBe(2026);
  });
});

// ------------------------------------------------------------------ business reports

describe("business reports walk: revenue and a 1099 edit", () => {
  it("shows revenue by month, then saves a reported 1099 amount that reconciles", async () => {
    const user = userEvent.setup();
    const a = await issued(100000, "2026-01-10");
    await recordManualPayment(repos, a.id, { amount_cents: 50000, paid_date: "2026-02-05" });

    render(
      <BusinessReportsPage repos={repos} onOpenPage={vi.fn()} asOfDate={new Date(2026, 5, 15)} />,
    );
    // The page opens on Profit & loss.
    await user.click(await screen.findByRole("tab", { name: "Revenue" }));
    const revenue = await screen.findByRole("table", { name: "Revenue" });
    const cells = (text: string) =>
      Array.from(
        (within(revenue).getByText(text, { exact: false }).closest("tr") as HTMLElement).children,
      ).map((c) => c.textContent);
    expect(cells("2026-01").slice(1)).toEqual(["$1,000.00", "$0.00", "$1,000.00", "$0.00"]);
    expect(cells("2026-02").slice(1)).toEqual(["$0.00", "$0.00", "$0.00", "$500.00"]);

    // 1099: reported $600.00 against $500.00 collected
    await user.click(screen.getByRole("tab", { name: "1099" }));
    const input = await screen.findByLabelText("Reported 1099 amount for Alpha Co");
    await user.type(input, "600.00");
    await user.tab();
    await screen.findByText("Saved 1099 amount for Alpha Co.");
    const report = await reconcile1099(repos, biz.id, 2026);
    expect(report.rows).toEqual([
      expect.objectContaining({
        customer_id: alpha.id,
        reported_cents: 60000,
        collected_cents: 50000,
        difference_cents: 10000,
      }),
    ]);
    const table = await screen.findByRole("table", { name: "1099 reconciliation" });
    const row = within(table).getByText("Alpha Co").closest("tr") as HTMLElement;
    expect(within(row).getByText(/Mismatch/)).toBeTruthy();
  });
});

// ------------------------------------------------------------------ invoice xlsx import wizard

describe("invoice xlsx import wizard walk", () => {
  interface Spec {
    number?: string;
    externalId?: string;
  }

  /** One invoice in the default template layout: 2 h at $100 = $200. */
  function workbookFor(spec: Spec): TrackerWorkbook {
    const cells: TrackerCell[] = [];
    const str = (row: number, col: number, text: string) =>
      cells.push({ row, col, kind: "string", text, isoDate: null, formula: null });
    const num = (row: number, col: number, text: string) =>
      cells.push({ row, col, kind: "number", text, isoDate: null, formula: null });
    const date = (row: number, col: number, isoDate: string) =>
      cells.push({ row, col, kind: "date", text: "46000", isoDate, formula: null });
    str(2, 3, "Date");
    date(2, 4, "2026-01-15");
    if (spec.number !== undefined) {
      str(3, 3, "Invoice #");
      num(3, 4, spec.number);
    }
    if (spec.externalId) {
      str(4, 3, "Customer ID");
      str(4, 4, spec.externalId);
    }
    str(8, 3, "Rate");
    num(8, 4, "100");
    str(11, 1, "Date");
    str(11, 2, "Description");
    str(11, 3, "Hours");
    str(11, 4, "Amount");
    date(12, 1, "2026-01-10");
    str(12, 2, "Consulting");
    num(12, 3, "2");
    num(12, 4, "200");
    str(14, 3, "Total");
    num(14, 4, "200");
    return { fileSha256: "0".repeat(64), sheets: [{ name: "Invoice", cells }] };
  }

  let workbooks: Record<string, TrackerWorkbook>;

  async function invoiceCount(): Promise<number> {
    const rows = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM invoices");
    return rows[0].n;
  }

  async function startWizard(paths: string[], onImported = vi.fn()) {
    const user = userEvent.setup();
    render(
      <InvoiceXlsxImportWizard
        open
        onClose={vi.fn()}
        businessId={biz.id}
        repos={repos}
        onImported={onImported}
      />,
    );
    dialog.open.mockResolvedValue(paths);
    await user.click(await screen.findByRole("button", { name: /Choose invoice files/ }));
    await screen.findByRole("list", { name: "Chosen files" });
    await user.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByRole("status", { name: "Import summary" });
    return user;
  }

  beforeEach(async () => {
    workbooks = {};
    bridge.readTrackerWorkbook.mockImplementation(async (path: string) => {
      const book = workbooks[path];
      if (book === undefined) throw new Error(`unexpected path ${path}`);
      return book;
    });
    bridge.attachInvoiceFile.mockImplementation(async (input: { sourcePath: string }) => ({
      kind: "attachment",
      archivedPath: `/archive/${input.sourcePath.split("/").pop()}`,
      sha256: "a".repeat(64),
      version: 1,
      deduplicated: false,
      specSha256: null,
    }));
    await createCustomer(repos, { business_id: biz.id, name: "Globex", external_id: "GLX" });
  });

  it("imports the new file, skips the duplicate and excludes the unmatched customer", async () => {
    await insertImportedInvoice(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      number: "9000",
      issue_date: "2025-01-01",
      due_date: "2025-01-31",
      sent_at: "2025-01-01",
      amount_cents: 1000,
      line_description: "Old",
      source_ref: "pre",
    });
    const before = await invoiceCount();
    workbooks["/in/a.xlsx"] = workbookFor({ number: "1001", externalId: "GLX" });
    workbooks["/in/b.xlsx"] = workbookFor({ number: "9000", externalId: "GLX" });
    workbooks["/in/c.xlsx"] = workbookFor({ number: "1003", externalId: "NOPE" });
    const onImported = vi.fn();
    const user = await startWizard(["/in/a.xlsx", "/in/b.xlsx", "/in/c.xlsx"], onImported);

    expect(screen.getByRole("status", { name: "Import summary" }).textContent).toContain(
      "1 to import, 1 duplicate, 1 excluded",
    );
    await user.click(screen.getByRole("button", { name: "Import" }));
    const results = await screen.findByRole("list", { name: "Results by file" });
    const items = within(results).getAllByRole("listitem");
    expect(items[0].textContent).toContain("a.xlsx: created invoice 1001");
    expect(items[1].textContent).toContain("b.xlsx: skipped (duplicate invoice number)");
    expect(items[2].textContent).toContain("c.xlsx: excluded");

    expect(await invoiceCount()).toBe(before + 1);
    const created = (await listInvoices(repos, { business_id: biz.id })).find(
      (i) => i.number === "1001",
    )!;
    expect(created).toMatchObject({ source: "manual_backfill", total_cents: 20000 });
    await waitFor(() => expect(onImported).toHaveBeenCalledTimes(1));
    expect(onImported.mock.calls[0][0]).toEqual([created.id]);
    expect(bridge.attachInvoiceFile).toHaveBeenCalledTimes(1);
  });

  it("shows an unparsed plan as Blocked and excluded, and creates no invoice", async () => {
    workbooks["/in/nonumber.xlsx"] = workbookFor({ externalId: "GLX" }); // no invoice number
    const user = await startWizard(["/in/nonumber.xlsx"]);

    expect(
      screen.getByText(/Blocked: this file cannot be imported and is excluded\./),
    ).toBeTruthy();
    expect(screen.getByRole("status", { name: "Import summary" }).textContent).toContain(
      "0 to import, 0 duplicate, 1 excluded",
    );
    await user.click(screen.getByRole("button", { name: "Import" }));
    const results = await screen.findByRole("list", { name: "Results by file" });
    expect(results.textContent).toContain("nonumber.xlsx: excluded");
    expect(await invoiceCount()).toBe(0);
    expect(bridge.attachInvoiceFile).not.toHaveBeenCalled();
  });
});
