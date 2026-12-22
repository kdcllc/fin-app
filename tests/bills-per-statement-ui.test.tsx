// @vitest-environment jsdom
/** Several bills for one payee and month in the grid, the month panel and the upload dialog. */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { openTestDb, type TestDb } from "./support/test-db";

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  storeBillDocument: vi.fn(),
  readDocumentPages: vi.fn(),
  rewriteIndexes: vi.fn(),
  findUnindexedLibraryFiles: vi.fn(),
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
    rewriteIndexes: mocks.rewriteIndexes,
    findUnindexedLibraryFiles: mocks.findUnindexedLibraryFiles,
  };
});

import { BillsGridPage } from "../src/pages/BillsGridPage";
import { BillUploadDialog } from "../src/pages/bills/BillUploadDialog";
import { BillMonthPanel } from "../src/pages/bills/BillMonthPanel";

const YEAR = 2026;
let t: TestDb;
let payeeId: number;
let firstId: number;
let secondId: number;

beforeEach(async () => {
  window.localStorage.clear();
  window.localStorage.setItem("finapp.bills.statusFilter", "[]");
  window.localStorage.setItem("finapp.bills.showAll", "true");
  t = openTestDb();
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.rewriteIndexes.mockResolvedValue(undefined);
  mocks.findUnindexedLibraryFiles.mockResolvedValue([]);
  mocks.invoke.mockRejectedValue(new Error("not available in tests"));
  mocks.readDocumentPages.mockResolvedValue({ pages: [], pageCount: 1, pagesUnread: 0 });
  payeeId = (await t.repos.payees.insert({ name: "Lumen Satellite" })).id;
  const first = await t.repos.bills.createBill(payeeId, "2026-11");
  const second = await t.repos.bills.createBill(payeeId, "2026-11");
  firstId = first.id;
  secondId = second.id;
  await t.repos.bills.updateFields(first.id, {
    amount_due_cents: 4321,
    due_date: "2026-11-25",
    statement_date: "2026-11-07",
    reviewed: true,
  });
  await t.repos.bills.updateFields(second.id, {
    amount_due_cents: 1234,
    due_date: "2026-12-05",
    statement_date: "2026-11-19",
    reviewed: true,
  });
});

afterEach(() => {
  cleanup();
  t.close();
  window.localStorage.clear();
});

describe("several bills in one month", () => {
  it("the grid cell shows both bills", async () => {
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);
    const one = await screen.findByRole("button", {
      name: `Bill Lumen Satellite November ${YEAR} 2026-11-07`,
    });
    const two = await screen.findByRole("button", {
      name: `Bill Lumen Satellite November ${YEAR} 2026-11-19`,
    });
    expect(one.textContent).toContain("43.21");
    expect(two.textContent).toContain("12.34");
  });

  it("the month panel lists a Bill button per bill and opens the right one", async () => {
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);
    await user.click(
      await screen.findByRole("button", { name: `Open Lumen Satellite November ${YEAR}` }),
    );
    expect(await screen.findByRole("button", { name: "Bill 2026-11-07" })).toBeTruthy();
    await user.click(await screen.findByRole("button", { name: "Bill 2026-11-19" }));
    const panel = await screen.findByRole("dialog", {
      name: `Bill: Lumen Satellite - November ${YEAR}`,
    });
    const shown = await within(panel).findByRole("button", { name: "Bill of 2026-11-19" });
    expect(shown.getAttribute("aria-pressed")).toBe("true");
    expect(
      within(panel)
        .getByRole("button", { name: "Bill of 2026-11-07" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
    expect(within(panel).getByText("Statement date").nextElementSibling?.textContent).toBe(
      "2026-11-19",
    );
  });

  it("the upload dialog offers a Bill select for a payment, defaulting by amount", async () => {
    const user = userEvent.setup();
    mocks.open.mockResolvedValue(["/invented/pay.pdf"]);
    mocks.readDocumentPages.mockResolvedValue({
      pages: [{ page_no: 1, text: "Payment Amount: $12.34\nPayment Date: 2026-11-25" }],
      pageCount: 1,
      pagesUnread: 0,
    });
    mocks.storeBillDocument.mockResolvedValue({
      bill: { id: secondId },
      document: { id: 1 },
      added: true,
      addedSecondBill: false,
      monthBillCount: 2,
      archive: { relativePath: "bills/Lumen Satellite/2026/11-2026-payment.pdf" },
      pagesUnread: 0,
    });
    render(
      <BillUploadDialog
        repos={t.repos}
        initialPayeeId={payeeId}
        initialYear={YEAR}
        initialMonth={11}
        onClose={() => undefined}
        onSaved={() => undefined}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Choose files" }));
    const kind = await screen.findByLabelText("Kind of pay.pdf");
    await user.selectOptions(kind, "payment");
    const select = (await screen.findByLabelText("Bill")) as HTMLSelectElement;
    expect(within(select).getAllByRole("option")).toHaveLength(3);
    expect(within(select).getByRole("option", { name: /A new bill/ })).toBeTruthy();
    expect(select.value).toBe(String(secondId));
    await user.selectOptions(select, String(firstId));
    await user.click(screen.getByRole("button", { name: "Save bill file" }));
    expect(mocks.storeBillDocument).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: "payment", billId: firstId }),
    );
  });

  it("tells the user when a statement was added as a second bill", async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    mocks.open.mockResolvedValue(["/invented/statement.pdf"]);
    mocks.storeBillDocument.mockResolvedValue({
      bill: { id: secondId },
      document: { id: 1 },
      added: true,
      addedSecondBill: true,
      monthBillCount: 2,
      archive: { relativePath: "bills/Lumen Satellite/2026/11-2026-statement.pdf" },
      pagesUnread: 0,
    });
    render(
      <BillUploadDialog
        repos={t.repos}
        initialPayeeId={payeeId}
        initialYear={YEAR}
        initialMonth={11}
        onClose={() => undefined}
        onSaved={onSaved}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Choose files" }));
    await user.click(await screen.findByRole("button", { name: "Save bill file" }));
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(onSaved.mock.calls[0][0]).toContain("Added as a second November bill");
  });
});

describe("separating two payments on one bill", () => {
  // Fails if a second payment file on a bill cannot be moved to a bill of its own.
  it("moves a payment file to a new bill from the month panel", async () => {
    const user = userEvent.setup();
    for (const [name, sha] of [
      ["one.pdf", "1"],
      ["two.pdf", "2"],
    ] as const) {
      await t.repos.bills.addDocument(firstId, {
        kind: "payment",
        archived_path: `bills/Lumen Satellite/2026/${name}`,
        sha256: sha.repeat(64),
        original_name: name,
        source: "upload",
      });
    }
    const notices: string[] = [];
    render(
      <BillMonthPanel
        repos={t.repos}
        payeeId={payeeId}
        payeeName="Lumen Satellite"
        year={YEAR}
        month={11}
        billId={firstId}
        onChanged={() => undefined}
        onNotice={(m) => notices.push(m)}
        onUpload={() => undefined}
        onClose={() => undefined}
      />,
    );
    const move = (await screen.findByLabelText("Move two.pdf")) as HTMLSelectElement;
    await user.selectOptions(move, "new");
    await vi.waitFor(async () =>
      expect((await t.repos.bills.listBillsForMonth(payeeId, "2026-11")).length).toBe(3),
    );
    expect((await t.repos.bills.listDocuments(firstId)).map((d) => d.original_name)).toEqual([
      "one.pdf",
    ]);
    expect(notices.join(" ")).toMatch(/moved to a new bill/);
  });

  it("the upload dialog can start a new bill for a payment", async () => {
    const user = userEvent.setup();
    mocks.open.mockResolvedValue(["/invented/pay.pdf"]);
    mocks.storeBillDocument.mockResolvedValue({
      bill: { id: 99 },
      document: { id: 1 },
      added: true,
      addedSecondBill: true,
      monthBillCount: 3,
      archive: { relativePath: "bills/Lumen Satellite/2026/11-2026-payment.pdf" },
      pagesUnread: 0,
    });
    render(
      <BillUploadDialog
        repos={t.repos}
        initialPayeeId={payeeId}
        initialYear={YEAR}
        initialMonth={11}
        onClose={() => undefined}
        onSaved={() => undefined}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Choose files" }));
    await user.selectOptions(await screen.findByLabelText("Kind of pay.pdf"), "payment");
    await user.selectOptions(await screen.findByLabelText("Bill"), "new");
    await user.click(screen.getByRole("button", { name: "Save bill file" }));
    expect(mocks.storeBillDocument).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ kind: "payment", billId: null, newBill: true }),
    );
  });
});

describe("one payment at a time in a cell with several", () => {
  // Fails if a cell with two payments can only be opened as a whole: each payment must open
  // on its own and be linkable to a bill of its own.
  it("opens one payment and links it to a new bill", async () => {
    const user = userEvent.setup();
    const bank = await t.repos.accounts.insert({ name: "Invented Bank", kind: "checking" });
    const base = { payee_id: payeeId, account_id: bank.id, category_id: null, memo: null };
    await t.repos.payments.insert({
      ...base,
      date: "2026-11-08",
      amount_cents: 7001,
      source: "manual",
    });
    const second = await t.repos.payments.insert({
      ...base,
      date: "2026-11-21",
      amount_cents: 2002,
      source: "manual",
    });
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);
    await user.click(
      await screen.findByRole("button", { name: "Open payment Lumen Satellite 2026-11-21 20.02" }),
    );
    const panel = await screen.findByRole("dialog", {
      name: `Bill: Lumen Satellite - November ${YEAR}`,
    });
    expect(await within(panel).findByText(/not linked to a bill yet/)).toBeTruthy();
    await user.click(within(panel).getByRole("button", { name: "Link to a new bill" }));
    await vi.waitFor(async () => {
      const links = await t.repos.bills.listLinks();
      expect(links.map((l) => l.transaction_id)).toEqual([second.id]);
    });
    const [link] = await t.repos.bills.listLinks();
    expect([firstId, secondId]).not.toContain(link.bill_id);
    expect(
      screen.getByRole("button", { name: `Open Lumen Satellite November ${YEAR}` }),
    ).toBeTruthy();
  });
});

describe("deleting a bill", () => {
  // Fails if an extra bill made by mistake cannot be removed from the month.
  it("deletes the bill shown and keeps the month's other bills", async () => {
    const user = userEvent.setup();
    const notices: string[] = [];
    let deleted = false;
    render(
      <BillMonthPanel
        repos={t.repos}
        payeeId={payeeId}
        payeeName="Lumen Satellite"
        year={YEAR}
        month={11}
        billId={secondId}
        onChanged={() => undefined}
        onNotice={(m) => notices.push(m)}
        onUpload={() => undefined}
        onBillDeleted={() => {
          deleted = true;
        }}
        onClose={() => undefined}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Delete bill" }));
    const confirm = await screen.findByRole("dialog", { name: "Delete bill" });
    expect(confirm.textContent).toMatch(/cannot be undone/);
    await user.click(within(confirm).getByRole("button", { name: "Delete bill" }));
    await vi.waitFor(() => expect(deleted).toBe(true));
    const left = await t.repos.bills.listBillsForMonth(payeeId, "2026-11");
    expect(left.map((e) => e.bill.id)).toEqual([firstId]);
    expect(notices.join(" ")).toMatch(/Bill deleted/);
  });
});

describe("Link manually", () => {
  // Fails if the dialog lists every outflow in the range instead of the bill's payee first.
  it("starts on the bill's payee and month, and All payees and search widen or narrow it", async () => {
    const user = userEvent.setup();
    const bank = await t.repos.accounts.insert({ name: "Invented Bank", kind: "checking" });
    const other = await t.repos.payees.insert({ name: "Corner Grocer" });
    const pay = (payee_id: number, date: string, amount_cents: number) =>
      t.repos.payments.insert({
        payee_id,
        account_id: bank.id,
        category_id: null,
        date,
        amount_cents,
        memo: null,
        source: "manual",
      });
    await pay(payeeId, "2026-11-20", 1234);
    await pay(other.id, "2026-11-21", 5678);
    await pay(other.id, "2026-11-22", 910);
    const bill = (await t.repos.bills.listForYear(YEAR)).find((b) => b.id === secondId)!;
    const { ManualLinkDialog } = await import("../src/pages/bills/BillMatching");
    render(
      <ManualLinkDialog
        repos={t.repos}
        bill={bill}
        onClose={() => undefined}
        onLinked={() => undefined}
      />,
    );
    const dialog = await screen.findByRole("dialog", { name: "Link a payment to Lumen Satellite" });
    const rowsShown = () =>
      within(within(dialog).getByRole("table")).getAllByRole("row").length - 1;
    await within(dialog).findByText(/1 payment from/);
    expect(rowsShown()).toBe(1);
    expect(within(dialog).getByRole("status").textContent).toMatch(/2 more from other payees/);
    await user.click(within(dialog).getByRole("button", { name: "All payees" }));
    expect(rowsShown()).toBe(3);
    await user.type(within(dialog).getByLabelText("Search"), "grocer 9.10");
    expect(rowsShown()).toBe(1);
    expect(within(dialog).getByText("2026-11-22")).toBeTruthy();
  });
});
