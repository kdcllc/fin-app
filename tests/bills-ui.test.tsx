// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { BillMonthStatus, Repositories } from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { addAccount, addTxn } from "./support/entities-fixture";

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  storeBillDocument: vi.fn(),
  readDocumentPages: vi.fn(),
  scanBackfillSource: vi.fn(),
  findUnindexedLibraryFiles: vi.fn(),
  openLibraryFile: vi.fn(),
  revealLibraryFile: vi.fn(),
  rewriteIndexes: vi.fn(),
  rewriteBillsIndex: vi.fn(),
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open, save: vi.fn() }));
vi.mock("../src/ai-settings", () => ({
  loadAiSettings: async () => ({
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 8192,
  }),
  resolveStatementsModel: () => null,
}));
vi.mock("../src/bill-library", async (importActual) => {
  const actual = await importActual<typeof import("../src/bill-library")>();
  return {
    ...actual,
    storeBillDocument: mocks.storeBillDocument,
    readDocumentPages: mocks.readDocumentPages,
    scanBackfillSource: mocks.scanBackfillSource,
    findUnindexedLibraryFiles: mocks.findUnindexedLibraryFiles,
    openLibraryFile: mocks.openLibraryFile,
    revealLibraryFile: mocks.revealLibraryFile,
    rewriteIndexes: mocks.rewriteIndexes,
    rewriteBillsIndex: mocks.rewriteBillsIndex,
  };
});

import { BillsGridPage } from "../src/pages/BillsGridPage";
import { BillUploadDialog } from "../src/pages/bills/BillUploadDialog";
import { BackfillWizard } from "../src/pages/bills/BackfillWizard";

const YEAR = 2026;

function storeResult(added = true) {
  return {
    bill: {
      id: 1,
      fields_reviewed: false,
      amount_due_cents: null,
      due_date: null,
      statement_date: null,
    },
    document: { id: 1 },
    added,
    archive: { relativePath: "bills/Northwind Power/2026/03-2026-statement.pdf" },
    pagesUnread: 0,
  };
}

describe("Bills UI", () => {
  let t: TestDb;

  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem("finapp.bills.statusFilter", "[]"); // these tests cover other grid behavior
    window.localStorage.setItem("finapp.bills.showAll", "true");
    t = openTestDb();
    for (const fn of Object.values(mocks)) fn.mockReset();
    mocks.findUnindexedLibraryFiles.mockResolvedValue([]);
    mocks.rewriteIndexes.mockResolvedValue(undefined);
    mocks.rewriteBillsIndex.mockResolvedValue(undefined);
    mocks.invoke.mockRejectedValue(new Error("not available in tests"));
  });

  afterEach(() => {
    cleanup();
    t.close();
    window.localStorage.clear();
  });

  async function seedPayee(name = "Northwind Power") {
    return t.repos.payees.insert({ name });
  }

  it("renders status markers with text for due, paid, partial and overdue and leaves other cells alone", async () => {
    const payee = await seedPayee();
    const mk = (
      month: number,
      status: BillMonthStatus["status"],
      paid: number,
    ): BillMonthStatus => ({
      bill_id: month,
      payee_id: payee.id,
      period: `${YEAR}-${String(month).padStart(2, "0")}`,
      amountDueCents: 12345,
      paidCents: paid,
      status,
      documentCounts: { statement: 1, payment: 0, other: 0 },
    });
    const repos: Repositories = {
      ...t.repos,
      bills: {
        ...t.repos.bills,
        getStatusForYear: async () => [
          mk(1, "due", 0),
          mk(2, "paid", 12345),
          mk(3, "partial", 5000),
          mk(4, "overdue", 0),
        ],
      },
    };
    render(<BillsGridPage repos={repos} initialYear={YEAR} />);
    const marker = async (month: string) =>
      (await screen.findByRole("button", { name: `Bill Northwind Power ${month} ${YEAR}` }))
        .textContent;
    expect(await marker("January")).toContain("Due");
    expect(await marker("February")).toContain("Paid");
    expect(await marker("March")).toContain("Partly paid");
    const april = await marker("April");
    expect(april).toContain("Overdue");
    expect(april).toContain("$123.45");
    expect(april).toContain("1 doc");
    expect(screen.queryByRole("button", { name: `Bill Northwind Power May ${YEAR}` })).toBeNull();
    // The payment cell itself is unchanged for a month without a bill.
    expect(
      screen.getByRole("button", { name: `Open Northwind Power May ${YEAR}` }).textContent,
    ).toBe("-");
  });

  it("uploads a PDF: fills the review form from page text, saves edited integer cents", async () => {
    const payee = await seedPayee();
    mocks.open.mockResolvedValue("/invented/northwind-march.pdf");
    mocks.readDocumentPages.mockResolvedValue({
      pages: [
        {
          page_no: 1,
          text: "Statement Date: 2026-03-01\nAmount Due: $123.45\nDue Date: 2026-03-20",
        },
      ],
      pageCount: 1,
      pagesUnread: 0,
    });
    mocks.storeBillDocument.mockResolvedValue(storeResult());
    const onSaved = vi.fn();
    const user = userEvent.setup();
    render(
      <BillUploadDialog
        repos={t.repos}
        initialPayeeId={payee.id}
        initialYear={YEAR}
        initialMonth={3}
        onClose={() => undefined}
        onSaved={onSaved}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Choose files" }));
    const amount = (await screen.findByLabelText("Amount due")) as HTMLInputElement;
    await waitFor(() => expect(amount.value).toBe("123.45"));
    expect((screen.getByLabelText("Due date (YYYY-MM-DD)") as HTMLInputElement).value).toBe(
      "2026-03-20",
    );
    expect(screen.getByText(/Read from: "Amount Due/)).toBeTruthy();
    expect(screen.getByText(/It will be stored as 03-2026-statement\.pdf/)).toBeTruthy();

    await user.clear(amount);
    await user.type(amount, "150.10");
    await user.click(screen.getByRole("button", { name: "Save bill file" }));

    await waitFor(() => expect(mocks.storeBillDocument).toHaveBeenCalledTimes(1));
    const input = mocks.storeBillDocument.mock.calls[0][1];
    expect(input).toMatchObject({
      payeeId: payee.id,
      period: "2026-03",
      kind: "statement",
      source: "upload",
      file: { path: "/invented/northwind-march.pdf" },
      fields: { amount_due_cents: 15010, due_date: "2026-03-20", reviewed: true },
    });
    expect(onSaved).toHaveBeenCalled();
  });

  it("shows a store error inline and keeps the dialog open", async () => {
    const payee = await seedPayee();
    mocks.open.mockResolvedValue("/invented/a.txt");
    const { BillLibraryError } = await import("../src/bill-library");
    mocks.storeBillDocument.mockRejectedValue(new BillLibraryError("disk full", "archive"));
    const user = userEvent.setup();
    render(
      <BillUploadDialog
        repos={t.repos}
        initialPayeeId={payee.id}
        initialYear={YEAR}
        initialMonth={3}
        onClose={() => undefined}
        onSaved={() => undefined}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Choose files" }));
    await user.click(await screen.findByRole("button", { name: "Save bill file" }));
    expect(await screen.findByText(/The file could not be copied: disk full/)).toBeTruthy();
  });

  async function seedMatchable() {
    const payee = await seedPayee();
    const bill = await t.repos.bills.upsertBill(payee.id, "2026-03");
    await t.repos.bills.updateFields(bill.id, {
      amount_due_cents: 12345,
      due_date: "2026-03-20",
      reviewed: true,
    });
    const checking = await addAccount(t, "Checking", "ASSET");
    const expense = await addAccount(t, "Utilities", "EXPENSE");
    const txn = await addTxn(t, "2026-03-18", expense, checking, 12345, payee.id);
    return { payee, bill, txn };
  }

  async function openPanelAndFind(user: ReturnType<typeof userEvent.setup>) {
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);
    await user.click(
      await screen.findByRole("button", { name: `Bill Northwind Power March ${YEAR}` }),
    );
    const panel = await screen.findByRole("dialog", {
      name: `Bill: Northwind Power - March ${YEAR}`,
    });
    await user.click(await within(panel).findByRole("button", { name: "Find payment" }));
    return panel;
  }

  it("filters by bill status like the Invoices page: due, overdue and partly paid at first", async () => {
    window.localStorage.removeItem("finapp.bills.statusFilter");
    const owing = await seedPayee();
    const bill = await t.repos.bills.upsertBill(owing.id, "2026-03");
    await t.repos.bills.updateFields(bill.id, {
      amount_due_cents: 4500,
      due_date: "2026-03-20",
      reviewed: true,
    });
    const settled = await seedPayee("Harbor Gas");
    const checking = await addAccount(t, "Checking", "ASSET");
    const expense = await addAccount(t, "Utilities", "EXPENSE");
    await addTxn(t, "2026-02-10", expense, checking, 3000, settled.id);

    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);
    const chips = await screen.findByRole("group", { name: "Bill status filter" });
    const pressed = (name: string) =>
      within(chips).getByRole("button", { name }).getAttribute("aria-pressed");
    expect(["Due", "Overdue", "Partly paid", "Paid"].map(pressed)).toEqual([
      "true",
      "true",
      "true",
      "false",
    ]);
    const table = await screen.findByRole("table", { name: `Bills grid ${YEAR}` });
    expect(within(table).getByRole("rowheader", { name: "Northwind Power" })).toBeTruthy();
    expect(within(table).queryByRole("rowheader", { name: "Harbor Gas" })).toBeNull();
    expect(
      screen.getByText(/Showing 1 payee with due, overdue, partly paid bills; 1 hidden/),
    ).toBeTruthy();

    // Only Paid: no paid bill this year, so nothing is listed.
    await user.click(within(chips).getByRole("button", { name: "Paid" }));
    for (const name of ["Due", "Overdue", "Partly paid"]) {
      await user.click(within(chips).getByRole("button", { name }));
    }
    expect(await screen.findByText(`No paid bills in ${YEAR}.`)).toBeTruthy();
    // Nothing selected shows every payee, as on the Invoices page.
    await user.click(within(chips).getByRole("button", { name: "Paid" }));
    expect(JSON.parse(window.localStorage.getItem("finapp.bills.statusFilter") ?? "null")).toEqual(
      [],
    );
    expect(await screen.findByRole("rowheader", { name: "Harbor Gas" })).toBeTruthy();
  });

  it("says when no bill is left to pay and offers every payee", async () => {
    window.localStorage.removeItem("finapp.bills.statusFilter");
    const settled = await seedPayee("Harbor Gas");
    const checking = await addAccount(t, "Checking", "ASSET");
    const expense = await addAccount(t, "Utilities", "EXPENSE");
    await addTxn(t, "2026-02-10", expense, checking, 3000, settled.id);
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);
    expect(await screen.findByText(`No due, overdue, partly paid bills in ${YEAR}.`)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show every payee" }));
    expect(await screen.findByRole("rowheader", { name: "Harbor Gas" })).toBeTruthy();
  });

  it("records a payment from the bill dialog when there is no transaction, and links it", async () => {
    const payee = await seedPayee();
    const bill = await t.repos.bills.upsertBill(payee.id, "2026-03");
    await t.repos.bills.updateFields(bill.id, {
      amount_due_cents: 12345,
      due_date: "2026-03-20",
      reviewed: true,
    });
    const checking = await addAccount(t, "Checking", "ASSET");
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);
    await user.click(
      await screen.findByRole("button", { name: `Bill Northwind Power March ${YEAR}` }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: `Bill: Northwind Power - March ${YEAR}`,
    });
    const record = within(dialog).getByRole("region", { name: "Record payment" });
    expect((within(record).getByLabelText("Amount") as HTMLInputElement).value).toBe("123.45");
    await user.selectOptions(await within(record).findByLabelText("Paid from"), String(checking));
    await user.click(within(record).getByRole("button", { name: "Record payment" }));
    await waitFor(async () => {
      const links = await t.repos.bills.listLinks();
      expect(links).toHaveLength(1);
      expect(links[0].bill_id).toBe(bill.id);
    });
    const payments = await t.repos.payments.list({ from: "2000-01-01", to: "2100-12-31" });
    expect(payments.map((p) => [p.payee_id, p.account_id, p.amount_cents])).toEqual([
      [payee.id, checking, 12345],
    ]);
  });

  it("accepting a suggestion links the payment and the bill shows as paid", async () => {
    const { bill, txn } = await seedMatchable();
    const user = userEvent.setup();
    const panel = await openPanelAndFind(user);
    expect(await within(panel).findByText("High")).toBeTruthy();
    // Nothing is linked before the click.
    expect(await t.repos.bills.listLinks()).toEqual([]);
    await user.click(within(panel).getByRole("button", { name: /^Accept match/ }));

    await waitFor(async () =>
      expect(await t.repos.bills.listLinks()).toEqual([{ bill_id: bill.id, transaction_id: txn }]),
    );
    const detail = (await t.repos.bills.listForYear(YEAR))[0];
    expect(detail.paid_cents).toBe(12345);
    expect(await within(panel).findByRole("button", { name: /^Unlink payment/ })).toBeTruthy();
    const marker = await screen.findByRole("button", {
      name: `Bill Northwind Power March ${YEAR}`,
    });
    await waitFor(() => expect(marker.textContent).toContain("Paid"));
  });

  it("index.csv is rewritten with the new amount due after an edit and the paid amount after a link", async () => {
    const actual =
      await vi.importActual<typeof import("../src/bill-library")>("../src/bill-library");
    mocks.rewriteIndexes.mockImplementation((r: Parameters<typeof actual.rewriteIndexes>[0]) =>
      actual.rewriteIndexes(r),
    );
    mocks.invoke.mockResolvedValue(undefined);
    const { bill } = await seedMatchable();
    await t.repos.bills.addDocument(bill.id, {
      sha256: "c",
      source: "upload",
      kind: "statement",
      archived_path: "bills/Northwind Power/2026/03-2026-statement.pdf",
      original_name: "march.pdf",
      page_count: 1,
      pages_unread: 0,
    });
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);
    await user.click(
      await screen.findByRole("button", { name: `Bill Northwind Power March ${YEAR}` }),
    );
    const panel = await screen.findByRole("dialog", {
      name: `Bill: Northwind Power - March ${YEAR}`,
    });
    await user.click(await within(panel).findByRole("button", { name: "Edit bill" }));
    const amount = await within(panel).findByLabelText("Amount due");
    await user.clear(amount);
    await user.type(amount, "124.00");
    await user.click(within(panel).getByRole("button", { name: "Save bill" }));
    const lastIndexCsv = () => {
      const calls = mocks.invoke.mock.calls.filter(
        (c) => c[0] === "bills_write_index" && (c[1] as { area?: string })?.area === "bills",
      );
      return String((calls[calls.length - 1]?.[1] as { csvText?: string } | undefined)?.csvText);
    };
    await waitFor(() => expect(lastIndexCsv()).toContain("124.00"));

    await user.click(await within(panel).findByRole("button", { name: "Find payment" }));
    await user.click(await within(panel).findByRole("button", { name: /^Accept match/ }));
    await waitFor(() => expect(lastIndexCsv()).toContain("123.45"));
    expect(lastIndexCsv()).toContain("124.00");
  });

  it("rejecting a suggestion ignores it through the repo and links nothing", async () => {
    const { bill, txn } = await seedMatchable();
    const user = userEvent.setup();
    const panel = await openPanelAndFind(user);
    await user.click(await within(panel).findByRole("button", { name: /^Reject match/ }));
    await waitFor(async () =>
      expect(await t.repos.bills.listIgnores()).toEqual([
        { bill_id: bill.id, transaction_id: txn },
      ]),
    );
    expect(await t.repos.bills.listLinks()).toEqual([]);
  });

  it("lists documents with 'Text not read' and 'N pages not read' and removes with a confirm", async () => {
    const payee = await seedPayee();
    const bill = await t.repos.bills.upsertBill(payee.id, "2026-03");
    const base = { sha256: "a", source: "upload" as const, kind: "statement" as const };
    await t.repos.bills.addDocument(bill.id, {
      ...base,
      archived_path: "bills/Northwind Power/2026/03-2026-statement.pdf",
      original_name: "scan-one.pdf",
      page_count: null,
      pages_unread: 1,
    });
    await t.repos.bills.addDocument(bill.id, {
      ...base,
      sha256: "b",
      kind: "payment",
      archived_path: "bills/Northwind Power/2026/03-2026-payment.pdf",
      original_name: "paid.pdf",
      page_count: 5,
      pages_unread: 3,
    });
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);
    await user.click(
      await screen.findByRole("button", { name: `Bill Northwind Power March ${YEAR}` }),
    );
    expect(await screen.findByText(/Text not read/)).toBeTruthy();
    expect(screen.getByText(/3 pages not read/)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Open scan-one.pdf" }));
    expect(mocks.openLibraryFile).toHaveBeenCalledWith(
      "bills/Northwind Power/2026/03-2026-statement.pdf",
    );
    await user.click(screen.getByRole("button", { name: "Show scan-one.pdf in folder" }));
    expect(mocks.revealLibraryFile).toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Delete scan-one.pdf" }));
    const confirm = await screen.findByRole("dialog", { name: "Delete document" });
    expect(confirm.textContent).toMatch(/is deleted from the bills folder too/);
    mocks.invoke.mockImplementation(async (cmd: string) =>
      cmd === "bills_delete_file" ? true : undefined,
    );
    await user.click(within(confirm).getByRole("button", { name: "Delete document" }));
    await waitFor(async () =>
      expect((await t.repos.bills.listDocuments(bill.id)).map((d) => d.original_name)).toEqual([
        "paid.pdf",
      ]),
    );
    // Its file is deleted with it, and the index files are rewritten.
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("bills_delete_file", {
        relativePath: "bills/Northwind Power/2026/03-2026-statement.pdf",
      }),
    );
    expect(mocks.invoke.mock.calls.some((c) => c[0] === "bills_write_index")).toBe(true);
    expect(await screen.findByText(/Deleted scan-one\.pdf and its file\./)).toBeTruthy();
  });

  it("backfill wizard: counts add up, unrecognised files must be assigned or left out, report lists left-out", async () => {
    const payee = await seedPayee();
    const seg = (...s: string[]) => ({
      relativeSegments: s,
      absolutePath: `/old/${s.join("/")}`,
      size: 10,
    });
    const rec = (file: string, label: string, month: number) => ({
      entry: seg(label, "2026", file),
      classification: {
        status: "recognised" as const,
        payeeLabel: label,
        year: 2026,
        month,
        kind: "statement" as const,
        ext: "pdf",
      },
    });
    const unrec = (file: string) => ({
      entry: seg("misc", file),
      classification: { status: "unrecognised" as const, reason: "too_shallow" as const },
    });
    mocks.open.mockResolvedValue("/old");
    mocks.scanBackfillSource.mockResolvedValue({
      recognised: [
        rec("01-2026-statement.pdf", "Northwind Power", 1),
        rec("02-2026-statement.pdf", "Contoso Water", 2),
      ],
      unrecognised: [unrec("scan-a.pdf"), unrec("scan-b.pdf")],
      skipped: [{ ...seg("link.pdf"), skippedReason: "symlink" as const }],
    });
    mocks.storeBillDocument
      .mockResolvedValueOnce(storeResult(false))
      .mockResolvedValue(storeResult(true));
    const onImported = vi.fn();
    const user = userEvent.setup();
    render(<BackfillWizard repos={t.repos} onClose={() => undefined} onImported={onImported} />);
    expect(screen.getByText(/never changed or moved/)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Choose folder" }));
    expect(await screen.findByText("Recognised: 2")).toBeTruthy();
    expect(screen.getByText("Unrecognised: 2")).toBeTruthy();
    expect(screen.getByText("Skipped: 1")).toBeTruthy();
    expect(screen.getByText("Total files: 5")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Next: payees" }));
    // The payee-key match pre-selects the existing payee; the unknown label defaults to create.
    expect(
      (screen.getByLabelText('Payee for folder "Northwind Power"') as HTMLSelectElement).value,
    ).toBe(String(payee.id));
    expect(
      (screen.getByLabelText('Payee for folder "Contoso Water"') as HTMLSelectElement).value,
    ).toBe("new");
    await user.click(screen.getByRole("button", { name: "Next: other files" }));

    const next = screen.getByRole("button", { name: "Next: import" }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    await user.click(screen.getByLabelText("Leave out misc/scan-a.pdf"));
    expect(next.disabled).toBe(true);
    await user.selectOptions(screen.getByLabelText("Payee for misc/scan-b.pdf"), String(payee.id));
    expect(next.disabled).toBe(false);
    expect(screen.getByText(/link\.pdf - link, not followed/)).toBeTruthy();

    await user.click(next);
    await user.click(screen.getByRole("button", { name: "Start import" }));
    const report = await screen.findByRole("region", { name: "Import report" });
    expect(within(report).getByText("Imported: 2")).toBeTruthy();
    expect(within(report).getByText("Already imported: 1")).toBeTruthy();
    expect(within(report).getByText("Left out: 1")).toBeTruthy();
    expect(within(report).getByText(/misc\/scan-a\.pdf/)).toBeTruthy();
    expect(within(report).getByText("scan-b.pdf")).toBeTruthy();
    expect(mocks.storeBillDocument).toHaveBeenCalledTimes(3);
    expect(mocks.storeBillDocument.mock.calls.every((c) => c[1].source === "backfill")).toBe(true);
    // The created payee exists once.
    expect((await t.repos.payees.list()).filter((p) => p.name === "Contoso Water")).toHaveLength(1);
    expect(onImported).toHaveBeenCalled();
  });

  it("new-files notice appears for unindexed files and imports a recognised one", async () => {
    const payee = await seedPayee();
    mocks.findUnindexedLibraryFiles.mockResolvedValue([
      {
        area: "bills",
        relativePath: "bills/Northwind Power/2026/03-2026-statement.pdf",
        sha256: "abc",
        absolutePath: "/invented/book/bills/Northwind Power/2026/03-2026-statement.pdf",
        classification: {
          status: "recognised",
          payeeLabel: "Northwind Power",
          year: 2026,
          month: 3,
          kind: "statement",
          ext: "pdf",
        },
      },
      {
        area: "insurance",
        relativePath: "insurance/Acme/2026/policy.pdf",
        sha256: "def",
        absolutePath: "/invented/book/insurance/Acme/2026/policy.pdf",
        classification: null,
      },
    ]);
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);
    expect(await screen.findByText(/2 files in the bills folder are not in the app/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Review" }));
    expect(screen.getByText(/add it from the Insurance page/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: /^Import bills\// }));

    await waitFor(async () =>
      expect(await t.repos.bills.listIndexedPaths()).toContain(
        "bills/Northwind Power/2026/03-2026-statement.pdf",
      ),
    );
    const docs = (await t.repos.bills.listForYear(YEAR))[0].documents;
    expect(docs[0]).toMatchObject({ source: "sync", pages_unread: 1, page_count: null });
    expect(docs[0].bill_id).toBeDefined();
    expect(payee.id).toBeGreaterThan(0);
    expect(await screen.findByText(/1 file in the bills folder is not in the app/)).toBeTruthy();
  });

  it("a payment upload saves the reviewed amount (integer cents) and date as editable inputs", async () => {
    const payee = await seedPayee();
    mocks.open.mockResolvedValue("/invented/northwind-march-paid.pdf");
    mocks.readDocumentPages.mockResolvedValue({
      pages: [{ page_no: 1, text: "Payment Amount: $45.67\nPayment Date: 2026-03-12" }],
      pageCount: 1,
      pagesUnread: 0,
    });
    mocks.storeBillDocument.mockResolvedValue(storeResult());
    const user = userEvent.setup();
    render(
      <BillUploadDialog
        repos={t.repos}
        initialPayeeId={payee.id}
        initialYear={YEAR}
        initialMonth={3}
        onClose={() => undefined}
        onSaved={() => undefined}
      />,
    );
    await user.selectOptions(await screen.findByLabelText("File kind"), "payment");
    await user.click(await screen.findByRole("button", { name: "Choose files" }));
    const amount = (await screen.findByLabelText("Payment amount")) as HTMLInputElement;
    await waitFor(() => expect(amount.value).toBe("45.67"));
    const date = screen.getByLabelText("Payment date (YYYY-MM-DD)") as HTMLInputElement;
    expect(date.value).toBe("2026-03-12");
    await user.clear(amount);
    await user.type(amount, "50.25");
    await user.clear(date);
    await user.type(date, "2026-03-14");
    await user.click(screen.getByRole("button", { name: "Save bill file" }));
    await waitFor(() => expect(mocks.storeBillDocument).toHaveBeenCalledTimes(1));
    expect(mocks.storeBillDocument.mock.calls[0][1]).toMatchObject({
      kind: "payment",
      documentFields: { amountCents: 5025, docDate: "2026-03-14" },
    });
  });

  it("a payee with a bill but no payments keeps its row while Show all payees is off", async () => {
    window.localStorage.setItem("finapp.bills.showAll", "false");
    const payee = await seedPayee("Harbor Water");
    await t.repos.bills.upsertBill(payee.id, `${YEAR}-04`);
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);
    expect(
      await screen.findByRole("button", { name: `Bill Harbor Water April ${YEAR}` }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: `Open Harbor Water May ${YEAR}` }).textContent).toBe(
      "-",
    );
  });

  it("Check for new files reports when nothing is new", async () => {
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);
    await screen.findByRole("heading", { level: 1, name: "Bills Grid" });
    await user.click(screen.getByRole("button", { name: "Check for new files" }));
    expect(await screen.findByText("No new files found.")).toBeTruthy();
  });

  it("Match all lists suggestions for unpaid bills and links nothing until Accept", async () => {
    await seedMatchable();
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);
    await user.click(await screen.findByRole("button", { name: "Match all" }));
    const view = await screen.findByRole("region", { name: `Match all ${YEAR}` });
    expect(await within(view).findByText("High")).toBeTruthy();
    expect(await t.repos.bills.listLinks()).toEqual([]);
    await user.click(within(view).getByRole("button", { name: /^Accept match/ }));
    await waitFor(async () => expect(await t.repos.bills.listLinks()).toHaveLength(1));
  });

  it("Match all is limited to the open year", async () => {
    const { payee } = await seedMatchable();
    const prior = await t.repos.bills.upsertBill(payee.id, "2025-03");
    await t.repos.bills.updateFields(prior.id, {
      amount_due_cents: 5555,
      due_date: "2025-03-20",
      reviewed: true,
    });
    const checking = await addAccount(t, "Savings", "ASSET");
    const expense = await addAccount(t, "Water", "EXPENSE");
    await addTxn(t, "2025-03-18", expense, checking, 5555, payee.id);
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);
    await user.click(await screen.findByRole("button", { name: "Match all" }));
    const view = await screen.findByRole("region", { name: `Match all ${YEAR}` });
    expect(await within(view).findByText("High")).toBeTruthy();
    expect(within(view).getAllByRole("button", { name: /^Accept match/ })).toHaveLength(1);
  });
});
