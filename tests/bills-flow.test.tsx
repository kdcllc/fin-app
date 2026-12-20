// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createFakeLibrary, type FakeLibrary } from "./fixtures/bills/fake-library";
import { openTestDb, type TestDb } from "./support/test-db";
import { addAccount, addTxn } from "./support/entities-fixture";

const { invokeMock, openMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  openMock: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openMock, save: vi.fn() }));
vi.mock("../src/ai-settings", () => ({
  loadAiSettings: async () => ({
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 8192,
  }),
  resolveStatementsModel: () => null,
}));

import { BillsGridPage } from "../src/pages/BillsGridPage";

const YEAR = 2026;
const SOURCE = "/inbox/northwind-march.pdf";

describe("bills flow: upload, review, match, new files (real library code, mocked Tauri)", () => {
  let t: TestDb;
  let lib: FakeLibrary;

  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem("finapp.bills.statusFilter", "[]"); // these tests cover other grid behavior
    window.localStorage.setItem("finapp.bills.showAll", "true");
    t = openTestDb();
    lib = createFakeLibrary();
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd, args) => lib.handle(cmd, args));
    openMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    t.close();
    window.localStorage.clear();
  });

  it("uploads a statement, shows it as due, finds the payment, accepts it and shows paid", async () => {
    const payee = await t.repos.payees.insert({ name: "Northwind Power" });
    const checking = await addAccount(t, "Checking", "ASSET");
    const utilities = await addAccount(t, "Utilities", "EXPENSE");
    const txn = await addTxn(t, "2026-03-18", utilities, checking, 12345, payee.id);
    lib.sources.set(SOURCE, {
      sha256: "e".repeat(64),
      pages: ["Statement Date: 2026-03-01\nAmount Due: $123.45"],
    });
    openMock.mockResolvedValue(SOURCE);
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);

    // Upload and review
    await user.click(await screen.findByRole("button", { name: "Upload bill file" }));
    await user.selectOptions(await screen.findByLabelText("Payee"), String(payee.id));
    await user.selectOptions(screen.getByLabelText("Month"), "March");
    await user.click(screen.getByRole("button", { name: "Choose files" }));
    const amount = (await screen.findByLabelText("Amount due")) as HTMLInputElement;
    await waitFor(() => expect(amount.value).toBe("123.45"));
    expect((screen.getByLabelText("Statement date (YYYY-MM-DD)") as HTMLInputElement).value).toBe(
      "2026-03-01",
    );
    await user.click(screen.getByRole("button", { name: "Save bill file" }));

    // The file was archived under the canonical name and recorded with its text
    const cell = await screen.findByRole("button", { name: `Bill Northwind Power March ${YEAR}` });
    await waitFor(() => expect(cell.textContent).toContain("Due"));
    expect(cell.textContent).not.toContain("Paid");
    expect(cell.textContent).not.toContain("Overdue");
    expect(cell.textContent).toContain("$123.45");
    expect([...lib.stored.keys()]).toEqual(["bills/Northwind Power/2026/03-2026-statement.pdf"]);
    const [bill] = await t.repos.bills.listForYear(YEAR);
    expect(bill).toMatchObject({ amount_due_cents: 12345, statement_date: "2026-03-01" });
    expect(bill.documents).toHaveLength(1);
    expect(await t.repos.bills.searchPages("Statement", 5)).toHaveLength(1);
    expect(await t.repos.bills.listPages("bill", bill.documents[0].id)).toHaveLength(1);
    expect(lib.indexWrites.at(-1)?.csvText).toContain("03-2026-statement.pdf");

    // Find payment and accept
    await user.click(cell);
    const panel = await screen.findByRole("dialog", {
      name: `Bill: Northwind Power - March ${YEAR}`,
    });
    await user.click(await within(panel).findByRole("button", { name: "Find payment" }));
    expect(await within(panel).findByText("High")).toBeTruthy();
    expect(await t.repos.bills.listLinks()).toEqual([]);
    await user.click(within(panel).getByRole("button", { name: /^Accept match/ }));

    await waitFor(async () =>
      expect(await t.repos.bills.listLinks()).toEqual([{ bill_id: bill.id, transaction_id: txn }]),
    );
    const paidCell = await screen.findByRole("button", {
      name: `Bill Northwind Power March ${YEAR}`,
    });
    await waitFor(() => expect(paidCell.textContent).toContain("Paid"));
    expect((await t.repos.bills.listForYear(YEAR))[0].paid_cents).toBe(12345);
  });

  it("the new-files notice finds an unindexed bill file and importing it adds the bill", async () => {
    const payee = await t.repos.payees.insert({ name: "Northwind Power" });
    lib.addLibraryFile("bills/Northwind Power/2026/04-2026-statement.pdf", {
      sha256: "f".repeat(64),
      pages: ["April statement text"],
    });
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);

    expect(await screen.findByText(/1 file in the bills folder is not in the app/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: `Bill Northwind Power April ${YEAR}` })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Review" }));
    await user.click(screen.getByRole("button", { name: /^Import bills\// }));

    const cell = await screen.findByRole("button", { name: `Bill Northwind Power April ${YEAR}` });
    expect(cell).toBeTruthy();
    expect(await t.repos.bills.listIndexedPaths()).toEqual([
      "bills/Northwind Power/2026/04-2026-statement.pdf",
    ]);
    const [bill] = await t.repos.bills.listForYear(YEAR);
    expect(bill.payee_id).toBe(payee.id);
    expect(bill.documents[0]).toMatchObject({ source: "sync", page_count: 1, pages_unread: 0 });
    expect(screen.queryByText(/1 file in the bills folder is not in the app/)).toBeNull();
  });

  it("a scanned statement with no readable text is shown as unread, never as read", async () => {
    const payee = await t.repos.payees.insert({ name: "Northwind Power" });
    lib.sources.set(SOURCE, { sha256: "9".repeat(64), pages: ["", ""] });
    openMock.mockResolvedValue(SOURCE);
    const user = userEvent.setup();
    render(<BillsGridPage repos={t.repos} initialYear={YEAR} />);
    await user.click(await screen.findByRole("button", { name: "Upload bill file" }));
    await user.selectOptions(await screen.findByLabelText("Payee"), String(payee.id));
    await user.selectOptions(screen.getByLabelText("Month"), "March");
    await user.click(screen.getByRole("button", { name: "Choose files" }));
    await user.click(await screen.findByRole("button", { name: "Save bill file" }));

    const cell = await screen.findByRole("button", { name: `Bill Northwind Power March ${YEAR}` });
    const [bill] = await t.repos.bills.listForYear(YEAR);
    expect(bill.documents[0]).toMatchObject({ page_count: 2, pages_unread: 2 });
    expect(await t.repos.bills.listPages("bill", bill.documents[0].id)).toEqual([]);
    await user.click(cell);
    expect(await screen.findByText(/2 pages not read/)).toBeTruthy();
  });
});
