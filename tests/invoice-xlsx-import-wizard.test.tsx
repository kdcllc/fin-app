// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  createCustomer,
  getInvoiceDetail,
  insertImportedInvoice,
  type Business,
  type Customer,
  type Repositories,
  type TrackerCell,
  type TrackerWorkbook,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { InvoiceXlsxImportWizard } from "../src/modules/business/pages/InvoiceXlsxImportWizard";

const bridge = vi.hoisted(() => ({
  readTrackerWorkbook: vi.fn(),
  attachInvoiceFile: vi.fn(),
}));
const dialog = vi.hoisted(() => ({ open: vi.fn() }));

vi.mock("../src/modules/business/invoice-files", () => bridge);
vi.mock("@tauri-apps/plugin-dialog", () => dialog);

// ---------------------------------------------------------------- synthetic workbooks

interface InvoiceSpec {
  number: string;
  externalId?: string;
  company?: string;
  /** extra cells outside the template: [row, col, text] */
  stray?: Array<[number, number, string]>;
}

/** One invoice in the default template layout: 2 h at $100 = $200. */
function invoiceWorkbook(spec: InvoiceSpec): TrackerWorkbook {
  const cells: TrackerCell[] = [];
  const str = (row: number, col: number, text: string) =>
    cells.push({ row, col, kind: "string", text, isoDate: null, formula: null });
  const num = (row: number, col: number, text: string) =>
    cells.push({ row, col, kind: "number", text, isoDate: null, formula: null });
  const date = (row: number, col: number, iso: string) =>
    cells.push({ row, col, kind: "date", text: "46000", isoDate: iso, formula: null });
  str(2, 3, "Date");
  date(2, 4, "2026-01-15");
  str(3, 3, "Invoice #");
  num(3, 4, spec.number);
  if (spec.externalId) {
    str(4, 3, "Customer ID");
    str(4, 4, spec.externalId);
  }
  if (spec.company) str(6, 2, spec.company);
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
  for (const [r, c, text] of spec.stray ?? []) str(r, c, text);
  return { fileSha256: "0".repeat(64), sheets: [{ name: "Invoice", cells }] };
}

let t: TestDb;
let repos: Repositories;
let biz: Business;
let cust: Customer;
let workbooks: Record<string, TrackerWorkbook | Error>;

async function invoiceCount(): Promise<number> {
  const rows = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM invoices");
  return rows[0].n;
}

beforeEach(async () => {
  workbooks = {};
  bridge.readTrackerWorkbook.mockReset();
  bridge.readTrackerWorkbook.mockImplementation(async (path: string) => {
    const wb = workbooks[path];
    if (wb === undefined) throw new Error(`unexpected path ${path}`);
    if (wb instanceof Error) throw wb;
    return wb;
  });
  bridge.attachInvoiceFile.mockReset();
  bridge.attachInvoiceFile.mockImplementation(async (input: { sourcePath: string }) => ({
    kind: "attachment",
    archivedPath: `/archive/${input.sourcePath.split("/").pop()}`,
    sha256: "a".repeat(64),
    version: 1,
    deduplicated: false,
    specSha256: null,
  }));
  dialog.open.mockReset();
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
  cust = await createCustomer(repos, { business_id: biz.id, name: "Globex", external_id: "GLX" });
});

afterEach(() => {
  cleanup();
  t.close();
});

function renderWizard(props: { onImported?: (ids: number[]) => void; open?: boolean } = {}) {
  const onClose = vi.fn();
  render(
    <InvoiceXlsxImportWizard
      open={props.open ?? true}
      onClose={onClose}
      businessId={biz.id}
      repos={repos}
      onImported={props.onImported}
    />,
  );
  return onClose;
}

async function pick(user: ReturnType<typeof userEvent.setup>, paths: string[]) {
  dialog.open.mockResolvedValue(paths);
  await user.click(await screen.findByRole("button", { name: /Choose invoice files/ }));
  await screen.findByRole("list", { name: "Chosen files" });
}

const clickButton = (user: ReturnType<typeof userEvent.setup>, name: string) =>
  user.click(screen.getByRole("button", { name }));

describe("InvoiceXlsxImportWizard", () => {
  it("batch: imports the new file, skips the duplicate, excludes the unmatched customer", async () => {
    const user = userEvent.setup();
    await insertImportedInvoice(repos, {
      business_id: biz.id,
      customer_id: cust.id,
      number: "9000",
      issue_date: "2025-01-01",
      due_date: "2025-01-31",
      sent_at: "2025-01-01",
      amount_cents: 1000,
      line_description: "Old",
      source_ref: "pre",
    });
    const before = await invoiceCount();
    workbooks["/in/a.xlsx"] = invoiceWorkbook({ number: "1001", externalId: "GLX" });
    workbooks["/in/b.xlsx"] = invoiceWorkbook({ number: "9000", externalId: "GLX" });
    workbooks["/in/c.xlsx"] = invoiceWorkbook({ number: "1003", externalId: "NOPE" });
    const onImported = vi.fn();
    renderWizard({ onImported });
    await pick(user, ["/in/a.xlsx", "/in/b.xlsx", "/in/c.xlsx"]);
    await clickButton(user, "Next");
    await screen.findByRole("status", { name: "Import summary" });
    expect(screen.getByRole("status", { name: "Import summary" }).textContent).toContain(
      "1 to import, 1 duplicate, 1 excluded",
    );
    expect(screen.getByText(/Will be skipped/)).toBeTruthy();
    expect(screen.getByText(/Excluded until a customer is chosen/)).toBeTruthy();
    await clickButton(user, "Import");
    const results = await screen.findByRole("list", { name: "Results by file" });
    const items = within(results).getAllByRole("listitem");
    expect(items[0].textContent).toContain("a.xlsx: created invoice 1001");
    expect(items[1].textContent).toContain("b.xlsx: skipped (duplicate invoice number)");
    expect(items[2].textContent).toContain("c.xlsx: excluded");
    expect(await invoiceCount()).toBe(before + 1);
    await waitFor(() => expect(onImported).toHaveBeenCalledTimes(1));
    expect(onImported.mock.calls[0][0]).toHaveLength(1);
    expect(bridge.attachInvoiceFile).toHaveBeenCalledTimes(1);
  });

  it("shows the error message when a plan is skipped by an in-transaction failure", async () => {
    const user = userEvent.setup();
    workbooks["/in/a.xlsx"] = invoiceWorkbook({ number: "1001", externalId: "GLX" });
    const failing: Repositories = {
      ...repos,
      withTransaction: async () => {
        throw new Error("disk exploded");
      },
    };
    render(<InvoiceXlsxImportWizard open onClose={vi.fn()} businessId={biz.id} repos={failing} />);
    await pick(user, ["/in/a.xlsx"]);
    await clickButton(user, "Next");
    await clickButton(user, "Import");
    const results = await screen.findByRole("list", { name: "Results by file" });
    expect(within(results).getAllByRole("listitem")[0].textContent).toContain(
      "a.xlsx: skipped (could not be parsed: disk exploded)",
    );
    expect(await invoiceCount()).toBe(0);
  });

  it("chosen customer includes a needs_customer file", async () => {
    const user = userEvent.setup();
    workbooks["/in/c.xlsx"] = invoiceWorkbook({ number: "1003" });
    renderWizard();
    await pick(user, ["/in/c.xlsx"]);
    await clickButton(user, "Next");
    await user.selectOptions(
      await screen.findByLabelText(/^Customer for c\.xlsx/),
      String(cust.id),
    );
    expect(screen.getByRole("status", { name: "Import summary" }).textContent).toContain(
      "1 to import, 0 duplicate, 0 excluded",
    );
    await clickButton(user, "Import");
    await screen.findByRole("list", { name: "Results by file" });
    expect(await invoiceCount()).toBe(1);
  });

  it("unparsed: renders every unparsed cell with address and reason, counts match the plan", async () => {
    const user = userEvent.setup();
    workbooks["/in/a.xlsx"] = invoiceWorkbook({
      number: "1001",
      externalId: "GLX",
      stray: [
        [20, 0, "stray note"],
        [21, 1, "another"],
        [22, 2, "third"],
      ],
    });
    renderWizard();
    await pick(user, ["/in/a.xlsx"]);
    await clickButton(user, "Next");
    const section = await screen.findByRole("region", { name: "Unparsed cells of a.xlsx" });
    const rows = within(section).getAllByTestId("unparsed-cell");
    expect(rows).toHaveLength(3);
    expect(within(section).getByText("Invoice!A21")).toBeTruthy();
    expect(within(section).getByText("stray note")).toBeTruthy();
    expect(within(section).getByText("Invoice!B22")).toBeTruthy();
    expect(within(section).getByText("Invoice!C23")).toBeTruthy();
    expect(within(section).getAllByText("unrecognised cell")).toHaveLength(3);
    const counts = screen.getByRole("status", { name: "Counts for a.xlsx" }).textContent ?? "";
    expect(counts).toMatch(/^\d+ fields mapped, 3 unparsed cells$/);
    expect(Number(counts.split(" ")[0])).toBeGreaterThan(5);
  });

  it("read failure: lists the failed file and still imports the other", async () => {
    const user = userEvent.setup();
    workbooks["/in/bad.xlsx"] = new Error("corrupt workbook");
    workbooks["/in/a.xlsx"] = invoiceWorkbook({ number: "1001", externalId: "GLX" });
    renderWizard();
    await pick(user, ["/in/bad.xlsx", "/in/a.xlsx"]);
    expect(screen.getByText(/bad\.xlsx/).textContent).toContain("corrupt workbook");
    await clickButton(user, "Next");
    await screen.findByRole("status", { name: "Import summary" });
    await clickButton(user, "Import");
    const results = await screen.findByRole("list", { name: "Results by file" });
    const text = results.textContent ?? "";
    expect(text).toContain("bad.xlsx: read failed: corrupt workbook");
    expect(text).toContain("a.xlsx: created invoice 1001");
    expect(await invoiceCount()).toBe(1);
  });

  it("read failure of every file keeps Next disabled", async () => {
    const user = userEvent.setup();
    workbooks["/in/bad.xlsx"] = new Error("corrupt workbook");
    renderWizard();
    await pick(user, ["/in/bad.xlsx"]);
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("attach failure: keeps the invoice, marks the file, others succeed", async () => {
    const user = userEvent.setup();
    workbooks["/in/a.xlsx"] = invoiceWorkbook({ number: "1001", externalId: "GLX" });
    workbooks["/in/b.xlsx"] = invoiceWorkbook({ number: "1002", externalId: "GLX" });
    bridge.attachInvoiceFile.mockImplementation(async (input: { sourcePath: string }) => {
      if (input.sourcePath === "/in/a.xlsx") throw new Error("disk full");
      return {
        kind: "attachment",
        archivedPath: "/archive/b.xlsx",
        sha256: "b".repeat(64),
        version: 1,
        deduplicated: false,
        specSha256: null,
      };
    });
    renderWizard();
    await pick(user, ["/in/a.xlsx", "/in/b.xlsx"]);
    await clickButton(user, "Next");
    await screen.findByRole("status", { name: "Import summary" });
    await clickButton(user, "Import");
    const results = await screen.findByRole("list", { name: "Results by file" });
    const text = results.textContent ?? "";
    expect(text).toContain("a.xlsx: imported 1001, attachment failed: disk full");
    expect(text).toContain("b.xlsx: created invoice 1002");
    expect(await invoiceCount()).toBe(2);
  });

  it("picker: closed renders nothing; cancelling the picker stays on step 1", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <InvoiceXlsxImportWizard open={false} onClose={vi.fn()} businessId={biz.id} repos={repos} />,
    );
    expect(container.innerHTML).toBe("");
    cleanup();

    renderWizard();
    dialog.open.mockResolvedValue(null);
    await user.click(await screen.findByRole("button", { name: /Choose invoice files/ }));
    await waitFor(() => expect(dialog.open).toHaveBeenCalledTimes(1));
    expect(dialog.open.mock.calls[0][0].multiple).toBe(true);
    expect(screen.queryByRole("list", { name: "Chosen files" })).toBeNull();
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("navigation", { name: "Invoice import progress" })).toBeTruthy();
  });

  it("backfill: created invoices are manual_backfill with the number verbatim and exact lines", async () => {
    const user = userEvent.setup();
    workbooks["/in/a.xlsx"] = invoiceWorkbook({ number: "1001", externalId: "GLX" });
    renderWizard();
    await pick(user, ["/in/a.xlsx"]);
    await clickButton(user, "Next");
    await screen.findByRole("status", { name: "Import summary" });
    await clickButton(user, "Import");
    await screen.findByRole("list", { name: "Results by file" });
    const rows = await t.db.select<{ id: number }>("SELECT id FROM invoices");
    expect(rows).toHaveLength(1);
    const detail = await getInvoiceDetail(repos, rows[0].id);
    expect(detail?.source).toBe("manual_backfill");
    expect(detail?.number).toBe("1001");
    expect(detail?.customer_id).toBe(cust.id);
    expect(detail?.lines).toHaveLength(1);
    expect(detail?.lines[0].quantity_milli).toBe(2000);
    expect(detail?.lines[0].unit_price_cents).toBe(10000);
    expect(detail?.lines[0].amount_cents).toBe(20000);
    expect(detail?.documents.some((d) => d.archived_path === "/archive/a.xlsx")).toBe(true);
    expect(bridge.attachInvoiceFile.mock.calls[0][0]).toMatchObject({
      sourcePath: "/in/a.xlsx",
      invoiceNumber: "1001",
      customerLabel: "Globex",
      year: 2026,
    });
  });
});
