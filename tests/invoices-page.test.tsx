// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  archiveCustomer,
  computeTotals,
  createBusiness,
  createCustomer,
  createDraft,
  getInvoiceDetail,
  issueInvoice,
  listInvoices,
  linkPaymentToDeposit,
  recordManualPayment,
  setDepositAccounts,
  updateBusiness,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { InvoicesPage } from "../src/modules/business/pages/InvoicesPage";

const bridge = vi.hoisted(() => ({
  archiveInvoiceDocuments: vi.fn(),
  attachInvoiceFile: vi.fn(),
}));
const dialog = vi.hoisted(() => ({ open: vi.fn() }));
const opener = vi.hoisted(() => ({
  revealItemInDir: vi.fn(async () => {}),
  openUrl: vi.fn(async () => {}),
}));

vi.mock("../src/modules/business/invoice-files", () => bridge);
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
vi.mock("@tauri-apps/plugin-opener", () => opener);
vi.mock("../src/modules/business/pages/TrackerImportWizard", () => ({
  TrackerImportWizard: (props: { open: boolean; businessId: number; onClose: () => void }) =>
    props.open ? (
      <div role="dialog" aria-label="Tracker wizard">
        wizard for business {props.businessId}
        <button onClick={props.onClose}>Close wizard</button>
      </div>
    ) : null,
}));

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;

const THIS_YEAR = new Date().getFullYear();

function renderPage(focusInvoiceId?: number | null) {
  return render(
    <InvoicesPage repos={repos} onOpenPage={vi.fn()} focusInvoiceId={focusInvoiceId} />,
  );
}

function item(description: string, cents: number, taxable = true) {
  return {
    kind: "item" as const,
    description,
    quantity_milli: 1000,
    unit_price_cents: cents,
    taxable,
  };
}

async function issued(customerId: number, cents: number, issueDate: string) {
  const draft = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customerId,
    lines: [item("Work", cents)],
  });
  return issueInvoice(repos, draft.id, { issueDate });
}

function dateField(name: string): HTMLElement {
  return screen.getByRole("textbox", { name });
}

/** Opens "More actions" and picks the menu item by its (unchanged) accessible name. */
async function menuAction(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole("button", { name: "More actions" }));
  await user.click(await screen.findByRole("menuitem", { name }));
}

beforeEach(async () => {
  // The fixtures date their invoices in January to March and need them past due; pin only the
  // Date (timers stay real) to mid-year so the suite does not depend on the day it runs.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(THIS_YEAR, 5, 15, 12) });
  bridge.archiveInvoiceDocuments.mockReset();
  bridge.attachInvoiceFile.mockReset();
  dialog.open.mockReset();
  opener.revealItemInDir.mockClear();
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
  alpha = await createCustomer(repos, {
    business_id: biz.id,
    name: "Alpha Co",
    default_rate_cents: 10000,
    line_prefix: "Consulting",
  });
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

describe("InvoicesPage list", () => {
  it("shows rows, status badges, paid/balance and totals; hides void by default", async () => {
    const user = userEvent.setup();
    const beta = await createCustomer(repos, { business_id: biz.id, name: "Beta LLC" });
    const a = await issued(alpha.id, 10000, `${THIS_YEAR}-01-05`); // overdue, partially paid
    await recordManualPayment(repos, a.id, {
      amount_cents: 2500,
      paid_date: `${THIS_YEAR}-01-20`,
    });
    const b = await issued(beta.id, 5000, `${THIS_YEAR}-01-06`);
    await recordManualPayment(repos, b.id, { amount_cents: 5000, paid_date: `${THIS_YEAR}-01-10` });
    const c = await issued(beta.id, 7000, `${THIS_YEAR}-01-07`);
    const { voidInvoice } = await import("../src/core");
    await voidInvoice(repos, c.id, "mistake");
    await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      lines: [item("Later", 900)],
    });

    renderPage();
    const table = await screen.findByRole("table", { name: "Invoices" });
    await within(table).findByText("Beta LLC");
    const badges = Array.from(table.querySelectorAll("[data-status]")).map((el) =>
      el.getAttribute("data-status"),
    );
    expect(badges.sort()).toEqual(["draft", "overdue", "paid"]);
    expect(within(table).getByText("Draft", { selector: "td" })).toBeTruthy();
    const overdue = table.querySelector("[data-status='overdue']")!.closest("tr") as HTMLElement;
    const cells = within(overdue)
      .getAllByRole("cell")
      .map((cell) => cell.textContent);
    expect(cells).toContain("$100.00");
    expect(cells).toContain("$25.00");
    expect(cells).toContain("$75.00");
    // totals: invoiced = 100 + 50 + 9 (draft) ; paid = 25 + 50 ; open = 75 (draft excluded)
    const totals = screen.getByRole("group", { name: "Invoice totals" });
    expect(totals.textContent).toContain("Invoiced $159.00");
    expect(totals.textContent).toContain("Paid $75.00");
    expect(totals.textContent).toContain("Open $75.00");

    // enabling Void shows the voided invoice and drops it from no totals
    await user.click(screen.getByRole("button", { name: "Void" }));
    await waitFor(() => expect(table.querySelector("[data-status='void']")).toBeTruthy());
    expect(screen.getByRole("group", { name: "Invoice totals" }).textContent).toContain(
      "Invoiced $159.00",
    );
  });

  it("filters by status chip, customer, year and text", async () => {
    const user = userEvent.setup();
    const beta = await createCustomer(repos, { business_id: biz.id, name: "Beta LLC" });
    await issued(alpha.id, 10000, `${THIS_YEAR}-02-01`);
    await issued(beta.id, 20000, `${THIS_YEAR}-02-02`);
    await issued(beta.id, 30000, "2019-03-03");

    renderPage();
    const table = await screen.findByRole("table", { name: "Invoices" });
    await within(table).findByText("Alpha Co");
    expect(within(table).queryByText("$300.00")).toBeNull(); // 2019 hidden by default year

    await user.clear(screen.getByLabelText("Year"));
    await waitFor(() => expect(within(table).getAllByText("$300.00").length).toBeGreaterThan(0));

    await user.selectOptions(screen.getByLabelText("Customer"), String(beta.id));
    await waitFor(() => expect(within(table).queryByText("Alpha Co")).toBeNull());

    await user.type(screen.getByLabelText("Search invoices"), "zzz-none");
    await waitFor(() => expect(within(table).queryByText("Beta LLC")).toBeNull());

    // status chip: turning off "Overdue" hides overdue rows (all fixtures are overdue)
    await user.clear(screen.getByLabelText("Search invoices"));
    await waitFor(() => expect(within(table).getAllByText("Beta LLC").length).toBe(2));
    await user.click(screen.getByRole("button", { name: "Overdue" }));
    await waitFor(() => expect(within(table).queryByText("Beta LLC")).toBeNull());
  });

  it("opens the tracker wizard with the business id and reloads when it closes", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("table", { name: "Invoices" });
    await user.click(screen.getByRole("button", { name: /Import tracker/ }));
    const wizard = await screen.findByRole("dialog", { name: "Tracker wizard" });
    expect(wizard.textContent).toContain(`business ${biz.id}`);

    await issued(alpha.id, 12300, `${THIS_YEAR}-03-03`);
    await user.click(screen.getByRole("button", { name: "Close wizard" }));
    expect((await screen.findAllByText("$123.00")).length).toBeGreaterThan(0);
  });
});

describe("InvoicesPage editor", () => {
  it("applies customer defaults to empty fields only and prefills tax from the business", async () => {
    const user = userEvent.setup();
    await updateBusiness(repos, biz.id, { default_tax_rate_bp: 825 });
    const beta = await createCustomer(repos, {
      business_id: biz.id,
      name: "Beta LLC",
      default_rate_cents: 20000,
      payment_terms_days: 14,
    });
    renderPage();
    await user.click(await screen.findByRole("button", { name: "New invoice" }));
    await screen.findByRole("form", { name: "Invoice editor" });
    expect((screen.getByLabelText("Tax (%)") as HTMLInputElement).value).toBe("8.25%");

    await user.selectOptions(screen.getByLabelText(/^Customer/), String(alpha.id));
    const rate = screen.getByLabelText("Hourly rate ($)") as HTMLInputElement;
    expect(rate.value).toBe("100.00");
    expect((screen.getByLabelText("Terms") as HTMLTextAreaElement).value).toBe(
      "Payment due within 30 days.",
    );

    // second customer: the already-filled fields stay
    await user.selectOptions(screen.getByLabelText(/^Customer/), String(beta.id));
    expect(rate.value).toBe("100.00");
    expect((screen.getByLabelText("Terms") as HTMLTextAreaElement).value).toBe(
      "Payment due within 30 days.",
    );
  });

  it("parses quantities and dollars by string, shows live totals equal to computeTotals, and saves", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "New invoice" }));
    await screen.findByRole("form", { name: "Invoice editor" });
    await user.selectOptions(screen.getByLabelText(/^Customer/), String(alpha.id));
    await user.clear(screen.getByLabelText("Tax (%)"));
    await user.type(screen.getByLabelText("Tax (%)"), "8.25");

    await user.click(screen.getByRole("button", { name: "Add item line" }));
    await user.type(screen.getByLabelText("Line 1 description"), "Widget");
    await user.clear(screen.getByLabelText("Line 1 quantity"));
    await user.type(screen.getByLabelText("Line 1 quantity"), "2.125");
    await user.type(screen.getByLabelText("Line 1 unit price"), "19.99");
    await user.click(screen.getByRole("button", { name: "Add expense line" }));
    await user.type(screen.getByLabelText("Line 2 description"), "Taxi");
    await user.type(screen.getByLabelText("Line 2 unit price"), "12.05");
    await user.click(screen.getByLabelText("Line 2 taxable"));
    await user.selectOptions(screen.getByLabelText("Discount"), "percent");
    await user.type(screen.getByLabelText("Discount (%)"), "10");

    const expected = computeTotals(
      [
        { quantity_milli: 2125, unit_price_cents: 1999, taxable: true },
        { quantity_milli: 1000, unit_price_cents: 1205, taxable: false },
      ],
      { tax_rate_bp: 825, discount_kind: "percent", discount_value: 1000 },
    );
    const cents = (n: number) => `$${(n / 100).toFixed(2)}`;
    expect(screen.getByTestId("total-subtotal").textContent).toBe(cents(expected.subtotal_cents));
    expect(screen.getByTestId("total-tax").textContent).toBe(cents(expected.tax_cents));
    expect(screen.getByTestId("total-total").textContent).toBe(cents(expected.total_cents));
    expect(expected.subtotal_cents).toBe(5453); // round(2.125 x 19.99) = 42.48 + 12.05, rounded half away

    await user.click(screen.getByRole("button", { name: "Save draft" }));
    await screen.findByRole("region", { name: "Invoice detail" });
    const [saved] = await listInvoices(repos, { business_id: biz.id });
    const detail = (await getInvoiceDetail(repos, saved.id))!;
    expect(detail.lines.map((l) => [l.quantity_milli, l.unit_price_cents, l.taxable])).toEqual([
      [2125, 1999, true],
      [1000, 1205, false],
    ]);
    expect(detail.total_cents).toBe(expected.total_cents);
    expect(detail.tax_rate_bp).toBe(825);
    expect(detail.discount_value).toBe(1000);
    expect(detail.source).toBe("app");
  });

  it("fills days with the typed hours-per-day (default 0) and rejects bad input inline", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "New invoice" }));
    await screen.findByRole("form", { name: "Invoice editor" });
    await user.selectOptions(screen.getByLabelText(/^Customer/), String(alpha.id));

    await user.click(screen.getByRole("button", { name: "Fill days" }));
    expect(await screen.findByText("Set the period start and end first.")).toBeTruthy();

    fireEvent.change(dateField("Period start"), { target: { value: "2026-03-02" } });
    fireEvent.change(dateField("Period end"), { target: { value: "2026-03-04" } });
    expect((screen.getByLabelText("Hours per day") as HTMLInputElement).value).toBe("0");
    await user.click(screen.getByRole("button", { name: "Fill days" }));
    expect((screen.getByLabelText("Line 3 hours") as HTMLInputElement).value).toBe("0");
    expect((screen.getByLabelText("Line 1 description") as HTMLInputElement).value).toBe(
      "Consulting",
    );
    expect((screen.getByLabelText("Line 1 unit price") as HTMLInputElement).value).toBe("100.00");

    await user.clear(screen.getByLabelText("Hours per day"));
    await user.type(screen.getByLabelText("Hours per day"), "7.5");
    await user.click(screen.getByRole("button", { name: "Fill days" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Replace" }),
    );
    expect((screen.getByLabelText("Line 2 hours") as HTMLInputElement).value).toBe("7.5");
    expect(screen.getByTestId("total-total").textContent).toBe("$2,250.00");

    // an invalid quantity blocks the save with an inline error
    await user.clear(screen.getByLabelText("Line 1 hours"));
    await user.type(screen.getByLabelText("Line 1 hours"), "abc");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText("Line 1: enter a quantity such as 7.5.")).toBeTruthy();
    expect(await listInvoices(repos, { business_id: biz.id })).toHaveLength(0);
  });

  it("creates a backfill draft with source manual_backfill when the checkbox is on", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "New invoice" }));
    await screen.findByRole("form", { name: "Invoice editor" });
    await user.selectOptions(screen.getByLabelText(/^Customer/), String(alpha.id));
    await user.click(screen.getByLabelText("Past invoice (backfill)"));
    await user.click(screen.getByRole("button", { name: "Add item line" }));
    await user.type(screen.getByLabelText("Line 1 unit price"), "10");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    await screen.findByRole("region", { name: "Invoice detail" });
    const [saved] = await listInvoices(repos, { business_id: biz.id });
    expect(saved.source).toBe("manual_backfill");
  });

  it("edits a draft, reorders/removes lines, and deletes an unnumbered draft", async () => {
    const user = userEvent.setup();
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      lines: [item("First", 1000), item("Second", 2000)],
    });
    renderPage(draft.id);
    await screen.findByRole("region", { name: "Invoice detail" });
    await user.click(screen.getByRole("button", { name: "Edit draft" }));
    await screen.findByRole("form", { name: "Invoice editor" });

    await user.click(screen.getByRole("button", { name: "Move line 2 up" }));
    expect((screen.getByLabelText("Line 1 description") as HTMLInputElement).value).toBe("Second");
    await user.click(screen.getByRole("button", { name: "Remove line 2" }));
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    await screen.findByRole("region", { name: "Invoice detail" });
    const saved = (await getInvoiceDetail(repos, draft.id))!;
    expect(saved.lines.map((l) => l.description)).toEqual(["Second"]);
    expect(saved.total_cents).toBe(2000);

    await user.click(screen.getByRole("button", { name: "Edit draft" }));
    await screen.findByRole("form", { name: "Invoice editor" });
    await user.click(screen.getByRole("button", { name: "Delete draft" }));
    const confirm = await screen.findByRole("dialog");
    await user.click(within(confirm).getByRole("button", { name: "Delete" }));
    await waitFor(async () => expect(await getInvoiceDetail(repos, draft.id)).toBeNull());
    expect(await screen.findByRole("table", { name: "Invoices" })).toBeTruthy();
  });
});

describe("InvoicesPage detail", () => {
  async function openDetail(id: number) {
    renderPage(id);
    await screen.findByRole("region", { name: "Invoice detail" });
  }

  it("opens the focused invoice and issues a draft showing the next number preview", async () => {
    const user = userEvent.setup();
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      lines: [item("Work", 10000)],
    });
    await openDetail(draft.id);
    // a draft's primary action is Issue; Mark sent is not offered
    expect(screen.queryByRole("button", { name: "Mark sent" })).toBeNull();
    expect(screen.getByRole("button", { name: "Generate PDF + XLSX" })).toHaveProperty(
      "disabled",
      true,
    );
    await user.click(screen.getByRole("button", { name: "Issue" }));
    const dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByLabelText(/Invoice number \(leave blank to use \S+\)/)).toBeTruthy();
    await user.click(within(dlg).getByRole("button", { name: "Confirm issue" }));
    const number = (await getInvoiceDetail(repos, draft.id))!.number!;
    expect(number).toBeTruthy();
    expect(await screen.findByText(`Issued as ${number}.`)).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: new RegExp(number) })).toBeTruthy(),
    );
  });

  it("marks sent and duplicates into a new draft in the editor", async () => {
    const user = userEvent.setup();
    const inv = await issued(alpha.id, 10000, `${THIS_YEAR}-01-05`);
    await openDetail(inv.id);
    await user.click(screen.getByRole("button", { name: "Mark sent" }));
    await waitFor(async () =>
      expect((await getInvoiceDetail(repos, inv.id))!.sent_at).toBeTruthy(),
    );

    await menuAction(user, "Duplicate");
    await screen.findByRole("form", { name: "Invoice editor" });
    const all = await listInvoices(repos, { business_id: biz.id });
    expect(all.filter((i) => i.status === "draft")).toHaveLength(1);
  });

  it("generates documents: records each new file with spec hash; dedup and errors record nothing", async () => {
    const user = userEvent.setup();
    const inv = await issued(alpha.id, 10000, `${THIS_YEAR}-01-05`);
    await openDetail(inv.id);
    const pdf = {
      kind: "pdf",
      archivedPath: "/book/invoices/Alpha Co/inv.pdf",
      sha256: "a".repeat(64),
      version: 1,
      deduplicated: false,
      specSha256: "s".repeat(64),
    };
    const xlsx = { ...pdf, kind: "xlsx", archivedPath: "/book/invoices/Alpha Co/inv.xlsx" };
    bridge.archiveInvoiceDocuments.mockResolvedValueOnce([pdf, xlsx]);
    await user.click(screen.getByRole("button", { name: "Generate PDF + XLSX" }));
    expect(await screen.findByText("Archived 2 documents.")).toBeTruthy();
    const call = bridge.archiveInvoiceDocuments.mock.calls[0][0];
    expect(call.customerLabel).toBe("Alpha Co");
    expect(call.year).toBe(THIS_YEAR);
    expect(call.formats).toEqual(["pdf", "xlsx"]);
    expect(call.existing).toEqual([]);
    expect(call.spec.number).toBe(inv.number);
    let docs = (await getInvoiceDetail(repos, inv.id))!.documents;
    expect(docs.map((d) => [d.kind, d.spec_sha256]).sort()).toEqual([
      ["pdf", "s".repeat(64)],
      ["xlsx", "s".repeat(64)],
    ]);
    expect(await screen.findByText(/PDF v1/)).toBeTruthy();

    // second run: the bridge reports spec-hash hits; existing is passed, nothing new recorded
    bridge.archiveInvoiceDocuments.mockResolvedValueOnce([
      { ...pdf, deduplicated: true },
      { ...xlsx, deduplicated: true },
    ]);
    await user.click(screen.getByRole("button", { name: "Generate PDF + XLSX" }));
    expect(await screen.findByText("Already archived.")).toBeTruthy();
    expect(bridge.archiveInvoiceDocuments.mock.calls[1][0].existing).toEqual([
      { kind: "pdf", specSha256: "s".repeat(64), archivedPath: pdf.archivedPath },
      { kind: "xlsx", specSha256: "s".repeat(64), archivedPath: xlsx.archivedPath },
    ]);
    docs = (await getInvoiceDetail(repos, inv.id))!.documents;
    expect(docs).toHaveLength(2);

    // byte-dedup hit onto a path with no row yet is still recorded
    bridge.archiveInvoiceDocuments.mockResolvedValueOnce([
      { ...pdf, archivedPath: "/book/invoices/restored.pdf", deduplicated: true },
    ]);
    await user.click(screen.getByRole("button", { name: "Generate PDF + XLSX" }));
    await waitFor(async () =>
      expect((await getInvoiceDetail(repos, inv.id))!.documents).toHaveLength(3),
    );

    // error path
    bridge.archiveInvoiceDocuments.mockRejectedValueOnce({ kind: "no_book_open" });
    await user.click(screen.getByRole("button", { name: "Generate PDF + XLSX" }));
    expect(await screen.findByText(/Open a book/)).toBeTruthy();
    expect((await getInvoiceDetail(repos, inv.id))!.documents).toHaveLength(3);
  });

  it("attaches a chosen file as an attachment document and reveals documents in the folder", async () => {
    const user = userEvent.setup();
    const inv = await issued(alpha.id, 10000, `${THIS_YEAR}-01-05`);
    await openDetail(inv.id);
    dialog.open.mockResolvedValueOnce("/home/me/old invoice.pdf");
    bridge.attachInvoiceFile.mockResolvedValueOnce({
      kind: "attachment",
      archivedPath: "/book/invoices/Alpha Co/old invoice.pdf",
      sha256: "b".repeat(64),
      version: 1,
      deduplicated: false,
      specSha256: null,
    });
    await menuAction(user, "Attach file");
    expect(await screen.findByText("File attached.")).toBeTruthy();
    const opts = dialog.open.mock.calls[0][0];
    expect(opts.filters[0].extensions).toEqual(["pdf", "xlsx", "xls"]);
    expect(bridge.attachInvoiceFile.mock.calls[0][0]).toMatchObject({
      sourcePath: "/home/me/old invoice.pdf",
      invoiceNumber: inv.number,
      customerLabel: "Alpha Co",
      year: THIS_YEAR,
    });
    const docs = (await getInvoiceDetail(repos, inv.id))!.documents;
    expect(docs).toHaveLength(1);
    expect(docs[0].kind).toBe("attachment");
    expect(docs[0].original_name).toBe("old invoice.pdf");

    await user.click(await screen.findByRole("button", { name: /Reveal old invoice.pdf/ }));
    expect(opener.revealItemInDir).toHaveBeenCalledWith("/book/invoices/Alpha Co/old invoice.pdf");
  });

  it("records a manual payment defaulting to the balance and shows an unlinked payment", async () => {
    const user = userEvent.setup();
    const inv = await issued(alpha.id, 10000, `${THIS_YEAR}-01-05`);
    await openDetail(inv.id);
    await user.click(screen.getByRole("button", { name: "Record payment" }));
    const dlg = await screen.findByRole("dialog");
    expect((within(dlg).getByLabelText("Amount ($)") as HTMLInputElement).value).toBe("100.00");
    await user.clear(within(dlg).getByLabelText("Amount ($)"));
    await user.type(within(dlg).getByLabelText("Amount ($)"), "40.50");
    fireEvent.change(within(dlg).getByRole("textbox", { name: "Paid date" }), {
      target: { value: `${THIS_YEAR}-02-01` },
    });
    await user.click(within(dlg).getByRole("button", { name: "Save payment" }));
    expect(await screen.findByText("Payment recorded.")).toBeTruthy();
    expect((await getInvoiceDetail(repos, inv.id))!.paid_cents).toBe(4050);
    expect(screen.getByText(/Not linked to a deposit/)).toBeTruthy();
    expect(screen.getByTestId("detail-balance").textContent).toBe("$59.50");
  });

  it("blocks voiding an invoice with payments, and voids one without", async () => {
    const user = userEvent.setup();
    const paid = await issued(alpha.id, 10000, `${THIS_YEAR}-01-05`);
    await recordManualPayment(repos, paid.id, {
      amount_cents: 100,
      paid_date: `${THIS_YEAR}-01-06`,
    });
    const clean = await issued(alpha.id, 5000, `${THIS_YEAR}-01-07`);

    renderPage(paid.id);
    await screen.findByRole("region", { name: "Invoice detail" });
    await menuAction(user, "Void");
    let dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByText(/Delete its payments first/)).toBeTruthy();
    expect(within(dlg).getByRole("button", { name: "Void invoice" })).toHaveProperty(
      "disabled",
      true,
    );
    cleanup();

    renderPage(clean.id);
    await screen.findByRole("region", { name: "Invoice detail" });
    await menuAction(user, "Void");
    dlg = await screen.findByRole("dialog");
    await user.click(within(dlg).getByRole("button", { name: "Void invoice" }));
    expect(await within(dlg).findByText("A void reason is required.")).toBeTruthy();
    await user.type(within(dlg).getByLabelText(/Void reason/), "Duplicate billing");
    await user.click(within(dlg).getByRole("button", { name: "Void invoice" }));
    expect(await screen.findByText("Invoice voided.")).toBeTruthy();
    expect((await getInvoiceDetail(repos, clean.id))!.void_reason).toBe("Duplicate billing");
  });

  it("creates a credit note within the balance, then writes off the rest after confirmation", async () => {
    const user = userEvent.setup();
    const inv = await issued(alpha.id, 10000, `${THIS_YEAR}-01-05`);
    await openDetail(inv.id);
    await menuAction(user, "Credit note");
    let dlg = await screen.findByRole("dialog");
    await user.type(within(dlg).getByLabelText(/Credit amount/), "150.00");
    await user.type(within(dlg).getByLabelText(/Credit reason/), "Goodwill");
    await user.click(within(dlg).getByRole("button", { name: "Create credit note" }));
    expect(await within(dlg).findByText(/cannot exceed the invoice balance/)).toBeTruthy();

    await user.clear(within(dlg).getByLabelText(/Credit amount/));
    await user.type(within(dlg).getByLabelText(/Credit amount/), "30.00");
    await user.click(within(dlg).getByRole("button", { name: "Create credit note" }));
    expect(await screen.findByText(/Credit note \S+ created\./)).toBeTruthy();
    expect((await getInvoiceDetail(repos, inv.id))!.credited_cents).toBe(3000);
    expect(await screen.findByRole("list", { name: "Credit notes" })).toBeTruthy();

    await menuAction(user, "Write off");
    dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByText(/remaining balance of 70.00/)).toBeTruthy();
    await user.click(within(dlg).getByRole("button", { name: "Write off" }));
    expect(await screen.findByText(/Written off with credit note/)).toBeTruthy();
    const after = (await getInvoiceDetail(repos, inv.id))!;
    expect(after.balance_cents).toBe(0);
    expect(after.display_status).toBe("paid");
  });

  it("never uses window.alert/confirm/prompt", async () => {
    const spies = [
      vi.spyOn(window, "alert").mockImplementation(() => {}),
      vi.spyOn(window, "confirm").mockImplementation(() => true),
      vi.spyOn(window, "prompt").mockImplementation(() => null),
    ];
    const user = userEvent.setup();
    const inv = await issued(alpha.id, 10000, `${THIS_YEAR}-01-05`);
    await openDetail(inv.id);
    await menuAction(user, "Write off");
    const dlg = await screen.findByRole("dialog");
    await user.click(within(dlg).getByRole("button", { name: "Write off" }));
    await screen.findByText(/Written off with credit note/);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    spies.forEach((s) => s.mockRestore());
  });
});

describe("InvoicesPage review fixes", () => {
  it("shows the linked deposit date and account in the payments panel", async () => {
    const root = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE system_role = ?",
      ["root_asset"],
    );
    const acct = (
      await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
        "Biz Checking",
        "ASSET",
        root[0].id,
      ])
    ).lastInsertId;
    const iroot = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE system_role = ?",
      ["root_income"],
    );
    const inc = (
      await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
        "Inc",
        "INCOME",
        iroot[0].id,
      ])
    ).lastInsertId;
    await setDepositAccounts(repos, biz.id, [acct]);
    const txn = (await t.db.execute("INSERT INTO transactions (date) VALUES (?)", ["2026-02-14"]))
      .lastInsertId;
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?), (?, ?, ?)",
      [txn, acct, 4000, txn, inc, -4000],
    );
    const inv = await issued(alpha.id, 10000, `${THIS_YEAR}-01-05`);
    await linkPaymentToDeposit(repos, inv.id, txn, 4000);
    // Make the payment date differ from the deposit date so the panel must use the deposit's.
    await t.db.execute("UPDATE invoice_payments SET paid_date = ? WHERE invoice_id = ?", [
      "2026-03-01",
      inv.id,
    ]);
    renderPage(inv.id);
    await screen.findByRole("region", { name: "Invoice detail" });
    const list = await screen.findByRole("list", { name: "Payments" });
    expect(list.textContent).toContain("Deposit Saturday, February 14, 2026");
    expect(list.textContent).toContain("Biz Checking");
  });

  it("opens the detail of a new invoice when focusInvoiceId changes", async () => {
    const a = await issued(alpha.id, 11100, `${THIS_YEAR}-01-05`);
    const b = await issued(alpha.id, 22200, `${THIS_YEAR}-01-06`);
    const r = renderPage(a.id);
    await screen.findByTestId("detail-total");
    expect(screen.getByTestId("detail-total").textContent).toBe("$111.00");
    r.rerender(<InvoicesPage repos={repos} onOpenPage={vi.fn()} focusInvoiceId={b.id} />);
    await waitFor(() => expect(screen.getByTestId("detail-total").textContent).toBe("$222.00"));
  });

  it("confirms before Fill days replaces meaningful hourly rows, and not for blank/zero rows", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "New invoice" }));
    await screen.findByRole("form", { name: "Invoice editor" });
    await user.selectOptions(screen.getByLabelText(/^Customer/), String(alpha.id));
    fireEvent.change(dateField("Period start"), { target: { value: "2026-03-02" } });
    fireEvent.change(dateField("Period end"), { target: { value: "2026-03-03" } });

    // no rows: no prompt; zero-hour blank-description rows (default prefix removed) also no prompt
    await user.click(screen.getByRole("button", { name: "Fill days" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await user.clear(screen.getByLabelText("Line 1 description"));
    await user.clear(screen.getByLabelText("Line 2 description"));
    await user.click(screen.getByRole("button", { name: "Fill days" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    // typed hours: prompt; Cancel keeps rows, Replace refills
    await user.clear(screen.getByLabelText("Line 1 hours"));
    await user.type(screen.getByLabelText("Line 1 hours"), "6");
    await user.click(screen.getByRole("button", { name: "Fill days" }));
    let dlg = await screen.findByRole("dialog");
    await user.click(within(dlg).getByRole("button", { name: "Cancel" }));
    expect((screen.getByLabelText("Line 1 hours") as HTMLInputElement).value).toBe("6");
    await user.click(screen.getByRole("button", { name: "Fill days" }));
    dlg = await screen.findByRole("dialog");
    await user.click(within(dlg).getByRole("button", { name: "Replace" }));
    await waitFor(() =>
      expect((screen.getByLabelText("Line 1 hours") as HTMLInputElement).value).toBe("0"),
    );
  });

  it("shows fractional line quantities with string formatting in the detail", async () => {
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      lines: [
        { kind: "hourly", description: "Half", quantity_milli: 2500, unit_price_cents: 1000 },
        { kind: "item", description: "Tiny", quantity_milli: 125, unit_price_cents: 1000 },
      ],
    });
    renderPage(draft.id);
    const table = await screen.findByRole("table", { name: "Invoice lines" });
    const body = table.querySelector("tbody") as HTMLElement;
    const qty = within(body)
      .getAllByRole("row")
      .map((r) => within(r).getAllByRole("cell")[3].textContent);
    expect(qty).toEqual(["2.5", "0.125"]);
  });

  it("totals the line quantities and amounts under the lines table", async () => {
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      lines: [
        { kind: "hourly", description: "Half", quantity_milli: 2500, unit_price_cents: 1000 },
        { kind: "item", description: "Tiny", quantity_milli: 125, unit_price_cents: 1000 },
        { kind: "item", description: "Box", quantity_milli: 3000, unit_price_cents: 333 },
      ],
    });
    renderPage(draft.id);
    const table = await screen.findByRole("table", { name: "Invoice lines" });
    const foot = table.querySelector("tfoot") as HTMLElement;
    expect(within(foot).getByRole("rowheader", { name: "Total" })).toBeTruthy();
    // 2.5 + 0.125 + 3 = 5.625; $25.00 + $1.25 + $9.99 = $36.24
    expect(within(foot).getByTestId("lines-total-qty").textContent).toBe("5.625");
    expect(within(foot).getByTestId("lines-total-amount").textContent).toContain("36.24");
  });

  async function linkedDepositInvoice() {
    const root = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE system_role = ?",
      ["root_asset"],
    );
    const acct = (
      await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
        "Biz Checking",
        "ASSET",
        root[0].id,
      ])
    ).lastInsertId;
    const iroot = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE system_role = ?",
      ["root_income"],
    );
    const inc = (
      await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
        "Inc",
        "INCOME",
        iroot[0].id,
      ])
    ).lastInsertId;
    await setDepositAccounts(repos, biz.id, [acct]);
    const txn = (await t.db.execute("INSERT INTO transactions (date) VALUES (?)", ["2026-02-14"]))
      .lastInsertId;
    await t.db.execute(
      "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?), (?, ?, ?)",
      [txn, acct, 4000, txn, inc, -4000],
    );
    const inv = await issued(alpha.id, 10000, `${THIS_YEAR}-01-05`);
    await linkPaymentToDeposit(repos, inv.id, txn, 4000);
    return inv;
  }

  it("deleting a payment (after confirmation) makes void possible", async () => {
    const user = userEvent.setup();
    const inv = await linkedDepositInvoice();
    renderPage(inv.id);
    await screen.findByRole("region", { name: "Invoice detail" });
    await user.click(await screen.findByRole("button", { name: /Delete payment \d+/ }));
    const confirm = await screen.findByRole("dialog");
    await user.click(within(confirm).getByRole("button", { name: "Delete payment" }));
    expect(await screen.findByText("Payment deleted.")).toBeTruthy();
    expect((await getInvoiceDetail(repos, inv.id))!.payments).toHaveLength(0);
    expect(screen.getByTestId("detail-balance").textContent).toBe("$100.00");

    await menuAction(user, "Void");
    const dlg = await screen.findByRole("dialog");
    expect(within(dlg).queryByText(/Delete its payments first/)).toBeNull();
    await user.type(within(dlg).getByLabelText(/Void reason/), "Billed in error");
    await user.click(within(dlg).getByRole("button", { name: "Void invoice" }));
    expect(await screen.findByText("Invoice voided.")).toBeTruthy();
    expect((await getInvoiceDetail(repos, inv.id))!.status).toBe("void");
  });

  it("unlinking keeps the payment as not linked, and void stays blocked", async () => {
    const user = userEvent.setup();
    const inv = await linkedDepositInvoice();
    renderPage(inv.id);
    await screen.findByRole("region", { name: "Invoice detail" });
    await user.click(
      await screen.findByRole("button", { name: /Unlink payment \d+ from deposit/ }),
    );
    expect(await screen.findByText("Payment unlinked from its deposit.")).toBeTruthy();
    const list = await screen.findByRole("list", { name: "Payments" });
    expect(list.textContent).toContain("Not linked to a deposit");
    expect(screen.queryByRole("button", { name: /Unlink payment/ })).toBeNull();
    const detail = (await getInvoiceDetail(repos, inv.id))!;
    expect(detail.payments).toHaveLength(1);
    expect(detail.payments[0].transaction_id).toBeNull();

    await menuAction(user, "Void");
    const dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByText(/Delete its payments first/)).toBeTruthy();
    expect(within(dlg).getByRole("button", { name: "Void invoice" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("cancelling the delete confirmation deletes nothing", async () => {
    const user = userEvent.setup();
    const inv = await issued(alpha.id, 10000, `${THIS_YEAR}-01-05`);
    await recordManualPayment(repos, inv.id, {
      amount_cents: 500,
      paid_date: `${THIS_YEAR}-01-06`,
    });
    renderPage(inv.id);
    await screen.findByRole("region", { name: "Invoice detail" });
    await user.click(await screen.findByRole("button", { name: /Delete payment \d+/ }));
    const confirm = await screen.findByRole("dialog");
    await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((await getInvoiceDetail(repos, inv.id))!.payments).toHaveLength(1);
    // a manual payment has no deposit link, so there is no unlink action for it
    expect(screen.queryByRole("button", { name: /Unlink payment/ })).toBeNull();
  });
});

describe("InvoicesPage archived customer", () => {
  it("editor keeps the draft's archived customer selectable with an (archived) suffix", async () => {
    const user = userEvent.setup();
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      lines: [item("First", 1000)],
    });
    const other = await createCustomer(repos, { business_id: biz.id, name: "Gone Inc" });
    await archiveCustomer(repos, alpha.id, true);
    await archiveCustomer(repos, other.id, true);
    renderPage(draft.id);
    await screen.findByRole("region", { name: "Invoice detail" });
    await user.click(screen.getByRole("button", { name: "Edit draft" }));
    await screen.findByRole("form", { name: "Invoice editor" });
    const select = screen.getByLabelText(/^Customer/) as HTMLSelectElement;
    expect(select.value).toBe(String(alpha.id));
    expect(within(select).getByRole("option", { name: "Alpha Co (archived)" })).toBeTruthy();
    expect(within(select).queryByRole("option", { name: /Gone Inc/ })).toBeNull();
  });
});
