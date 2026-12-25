// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  detectColumnMap,
  detectTrackerSheets,
  createCustomer,
  setDepositAccounts,
  type Business,
  type Customer,
  type Repositories,
  type TrackerCell,
  type TrackerSheet,
  type TrackerWorkbook,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { TrackerImportWizard } from "../src/modules/business/pages/TrackerImportWizard";

const bridge = vi.hoisted(() => ({ readTrackerWorkbook: vi.fn() }));
const dialog = vi.hoisted(() => ({ open: vi.fn() }));

vi.mock("../src/modules/business/invoice-files", () => bridge);
vi.mock("@tauri-apps/plugin-dialog", () => dialog);

// ---------------------------------------------------------------- synthetic workbook

type V = string | number | null | { date: string };

function sheet(name: string, rows: V[][]): TrackerSheet {
  const cells: TrackerCell[] = [];
  rows.forEach((row, r) =>
    row.forEach((v, c) => {
      if (v === null) return;
      const base = { row: r, col: c, formula: null };
      if (typeof v === "string") cells.push({ ...base, kind: "string", text: v, isoDate: null });
      else if (typeof v === "number") {
        cells.push({ ...base, kind: "number", text: String(v), isoDate: null });
      } else cells.push({ ...base, kind: "date", text: "46000", isoDate: v.date });
    }),
  );
  return { name, cells };
}

const d = (iso: string): V => ({ date: iso });

/** The tracker sheet is named "Billing" and is second; "Notes" is first and holds no invoices. */
function workbook(): TrackerWorkbook {
  return {
    fileSha256: "0".repeat(64),
    sheets: [
      sheet("Notes", [["Prepared by", "someone"]]),
      sheet("Billing", [
        ["Invoice Date", "Amount", "Invoice #", "Paid Date", "Deposit"],
        [d("2025-03-01"), 1000, "INV-101", d("2025-03-10"), 1500],
        [d("2025-03-02"), 500, "INV-102", d("2025-03-10"), null],
        [d("2025-04-01"), 700, "INV-103", null, null, "memo text"],
        [d("2024-12-01"), 300, "INV-099", null, null],
        ["soon", 100, "INV-104", null, null],
      ]),
      sheet("Other", [[d("2025-05-01"), 200, "INV-201"]]),
    ],
  };
}

let t: TestDb;
let repos: Repositories;
let biz: Business;
let cust: Customer;
let depositTxn: number;

async function seedLedgerDeposit(): Promise<number> {
  const root = async (role: string) =>
    (await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [role]))[0]
      .id;
  const acct = async (name: string, type: string, role: string) =>
    (
      await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
        name,
        type,
        await root(role),
      ])
    ).lastInsertId;
  const checking = await acct("Biz Checking", "ASSET", "root_asset");
  const income = await acct("Consulting", "INCOME", "root_income");
  await setDepositAccounts(repos, biz.id, [checking]);
  const txn = await t.db.execute("INSERT INTO transactions (date) VALUES (?)", ["2025-03-11"]);
  await t.db.execute(
    "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?), (?, ?, ?)",
    [txn.lastInsertId, checking, 150000, txn.lastInsertId, income, -150000],
  );
  return txn.lastInsertId;
}

async function invoiceCount(): Promise<number> {
  const rows = await t.db.select<{ n: number }>("SELECT COUNT(*) AS n FROM invoices");
  return rows[0].n;
}

beforeEach(async () => {
  bridge.readTrackerWorkbook.mockReset();
  bridge.readTrackerWorkbook.mockResolvedValue(workbook());
  dialog.open.mockReset();
  dialog.open.mockResolvedValue("/fixtures/synthetic-tracker.xlsx");
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
  cust = await createCustomer(repos, { business_id: biz.id, name: "Globex" });
  depositTxn = await seedLedgerDeposit();
});

afterEach(() => {
  cleanup();
  t.close();
});

function renderWizard(onClose = vi.fn()) {
  render(<TrackerImportWizard open onClose={onClose} businessId={biz.id} repos={repos} />);
  return onClose;
}

async function pickFileAndCustomer(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: /Choose \.xlsx file/ }));
  await screen.findByRole("table", { name: "Workbook sheets" });
  await screen.findByRole("option", { name: "Globex" });
  await user.selectOptions(screen.getByLabelText(/^Customer/), String(cust.id));
}

/** The wizard's default sampler, loaded lazily so the spy wraps real behaviour. */
function realSampler() {
  return (sh: TrackerSheet, afterRow: number | null) => {
    const out = new Map<number, string[]>();
    const cells = sh.cells
      .filter((c) => c.text.trim() !== "" && (afterRow === null || c.row > afterRow))
      .sort((a, b) => a.row - b.row);
    for (const c of cells) {
      const list = out.get(c.col) ?? [];
      if (list.length < 3) {
        list.push(c.text.trim());
        out.set(c.col, list);
      }
    }
    return out;
  };
}

const next = (user: ReturnType<typeof userEvent.setup>) =>
  user.click(screen.getByRole("button", { name: "Next" }));

describe("TrackerImportWizard", () => {
  it("runs the full path: preselect, multi-sheet, per-sheet mapping, year, unparsed cells, link override, commit, idempotent re-import", async () => {
    const user = userEvent.setup();
    const onClose = renderWizard();
    await pickFileAndCustomer(user);

    // every sheet is listed by name with its score; the best-scoring one (not first, not "Track") is preselected
    const sheets = screen.getByRole("table", { name: "Workbook sheets" });
    for (const name of ["Notes", "Billing", "Other"]) {
      expect(within(sheets).getByText(name)).toBeTruthy();
    }
    const box = (name: string) =>
      screen.getByRole("checkbox", { name: `Import sheet ${name}` }) as HTMLInputElement;
    expect(box("Billing").checked).toBe(true);
    expect(box("Notes").checked).toBe(false);
    expect(box("Other").checked).toBe(false);
    const billingRow = within(sheets).getByText("Billing").closest("tr") as HTMLElement;
    expect(billingRow.textContent).toContain("4");

    // multi-select: add the "Other" sheet
    await user.click(box("Other"));
    expect(box("Other").checked).toBe(true);
    await next(user);

    // step 2: one mapping block per selected sheet, with sample values
    expect(screen.getByText("Columns for sheet Billing")).toBeTruthy();
    expect(screen.getByText("Columns for sheet Other")).toBeTruthy();
    expect(screen.queryByText("Columns for sheet Notes")).toBeNull();
    const amount = screen.getByLabelText("Billing: Amount column") as HTMLSelectElement;
    expect(amount.value).toBe("1");
    expect(within(amount).getByRole("option", { name: /^B — 1000, 500, 700/ })).toBeTruthy();
    expect((screen.getByLabelText("Year") as HTMLSelectElement).value).toBe(
      String(new Date().getFullYear()),
    );
    await user.selectOptions(screen.getByLabelText("Year"), "2025");
    await next(user);

    // step 3: review
    await screen.findByRole("table", { name: "Tracker rows" });
    expect(screen.getByRole("status", { name: "Import counts" }).textContent).toContain(
      "4 new, 0 duplicate, 1 excluded, 1 unparsed rows, 2 unparsed cells",
    );
    const unparsed = screen.getByRole("region", { name: "Unparsed cells" });
    expect(within(unparsed).getByText("Billing!A6")).toBeTruthy();
    expect(within(unparsed).getByText("soon")).toBeTruthy();
    expect(within(unparsed).getByText("Billing!F4")).toBeTruthy();
    expect(within(unparsed).getByText("memo text")).toBeTruthy();
    const rows = screen.getByRole("table", { name: "Tracker rows" });
    expect(within(rows).getAllByText("Billing").length).toBe(5);
    expect(within(rows).getByText("Excluded (year)")).toBeTruthy();

    const group = screen.getByRole("group", { name: "Deposit group g:2025-03-10" });
    expect(group.textContent).toContain("2 invoice(s)");
    const link = within(group).getByLabelText(
      "Ledger deposit for g:2025-03-10",
    ) as HTMLSelectElement;
    expect(link.value).toBe(String(depositTxn));
    await user.selectOptions(link, "none"); // override the proposal
    expect(await invoiceCount()).toBe(0); // nothing written before Commit

    await user.click(screen.getByRole("button", { name: "Commit import" }));
    const results = await screen.findByRole("status", { name: "Import results" });
    expect(results.textContent).toContain("Imported: 4");
    expect(results.textContent).toContain("Duplicates skipped: 0");
    expect(results.textContent).toContain("Payments linked: 0");
    expect(results.textContent).toContain("Payments unlinked: 2");
    expect(await invoiceCount()).toBe(4);
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(onClose).toHaveBeenCalledTimes(1);

    // second import of the same workbook: idempotent, shows duplicates
    cleanup();
    renderWizard();
    await pickFileAndCustomer(user);
    await next(user);
    await user.selectOptions(screen.getByLabelText("Year"), "2025");
    await next(user);
    await screen.findByRole("table", { name: "Tracker rows" });
    expect(screen.getByRole("status", { name: "Import counts" }).textContent).toContain(
      "0 new, 3 duplicate, 1 excluded, 1 unparsed rows, 2 unparsed cells",
    );
    await user.click(screen.getByRole("button", { name: "Commit import" }));
    const again = await screen.findByRole("status", { name: "Import results" });
    expect(again.textContent).toContain("Imported: 0");
    expect(again.textContent).toContain("Duplicates skipped: 3");
    expect(await invoiceCount()).toBe(4);
  });

  it("keeps choices on Back and writes nothing on Cancel at the review step", async () => {
    const user = userEvent.setup();
    const onClose = renderWizard();
    await pickFileAndCustomer(user);
    await next(user);
    await user.selectOptions(screen.getByLabelText("Year"), "all");
    await next(user);
    await screen.findByRole("table", { name: "Tracker rows" });
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect((screen.getByLabelText("Year") as HTMLSelectElement).value).toBe("all");
    await next(user);
    await screen.findByRole("table", { name: "Tracker rows" });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(await invoiceCount()).toBe(0);
  });

  it("shows a column-map validation error inline and stays on the mapping step", async () => {
    const user = userEvent.setup();
    renderWizard();
    await pickFileAndCustomer(user);
    await next(user);
    await user.selectOptions(screen.getByLabelText("Billing: Amount column"), "0"); // same as date
    await next(user);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("same column twice");
    expect(screen.getByText("Columns for sheet Billing")).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Tracker rows" })).toBeNull();
  });

  it("shows reader errors by kind and requires a customer before Next", async () => {
    const user = userEvent.setup();
    bridge.readTrackerWorkbook.mockRejectedValueOnce({ kind: "non_xlsx", path: "/x/bad.csv" });
    renderWizard();
    await user.click(await screen.findByRole("button", { name: /Choose \.xlsx file/ }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Not an .xlsx workbook: /x/bad.csv");
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);

    await user.click(screen.getByRole("button", { name: /Choose \.xlsx file/ }));
    await screen.findByRole("table", { name: "Workbook sheets" });
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
    await user.selectOptions(screen.getByLabelText(/^Customer/), String(cust.id));
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
  });
  it("shows a detected column that has no cells (Amount header missing) in its select", async () => {
    const user = userEvent.setup();
    const wide = sheet("Wide", [
      ["Invoice Date", "Paid Date", "Invoice #", "Deposit", "Notes", "Extra"],
      [d("2025-03-01"), d("2025-03-10"), "INV-301", 100, "n", "x"],
    ]);
    bridge.readTrackerWorkbook.mockResolvedValue({ fileSha256: "0".repeat(64), sheets: [wide] });
    renderWizard();
    await pickFileAndCustomer(user);
    await next(user);
    const amount = screen.getByLabelText("Wide: Amount column") as HTMLSelectElement;
    expect(detectColumnMap(wide).map.amount).toBeGreaterThan(5);
    expect(amount.value).toBe(String(detectColumnMap(wide).map.amount));
  });

  it("shows 1-based row numbers in the rows table and deposit groups", async () => {
    const user = userEvent.setup();
    renderWizard();
    await pickFileAndCustomer(user);
    await next(user);
    await user.selectOptions(screen.getByLabelText("Year"), "2025");
    await next(user);
    const rows = await screen.findByRole("table", { name: "Tracker rows" });
    const first = within(rows).getByText("INV-101").closest("tr") as HTMLElement;
    expect(within(first).getAllByRole("cell")[1].textContent).toBe("2");
    const group = screen.getByRole("group", { name: "Deposit group g:2025-03-10" });
    expect(group.textContent).toContain("Billing row 2, Billing row 3");
  });

  it("disables Commit while the commit is in flight", async () => {
    const user = userEvent.setup();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let armed = false;
    const gated = {
      ...repos,
      withTransaction: async (fn: Parameters<Repositories["withTransaction"]>[0]) => {
        if (armed) await gate;
        return repos.withTransaction(fn);
      },
    } as Repositories;
    render(<TrackerImportWizard open onClose={vi.fn()} businessId={biz.id} repos={gated} />);
    await pickFileAndCustomer(user);
    await next(user);
    await user.selectOptions(screen.getByLabelText("Year"), "2025");
    await next(user);
    await screen.findByRole("table", { name: "Tracker rows" });
    armed = true;
    await user.click(screen.getByRole("button", { name: "Commit import" }));
    const busy = await screen.findByRole("button", { name: "Committing…" });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    expect(await invoiceCount()).toBe(0);
    release();
    await screen.findByRole("status", { name: "Import results" });
    expect(await invoiceCount()).toBe(3);
  });

  it("clears the error when going Back to the file step", async () => {
    const user = userEvent.setup();
    renderWizard();
    await pickFileAndCustomer(user);
    await next(user);
    await user.selectOptions(screen.getByLabelText("Billing: Amount column"), "0");
    await next(user);
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByRole("table", { name: "Workbook sheets" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("labels the progress nav as the tracker import", async () => {
    const user = userEvent.setup();
    renderWizard();
    await pickFileAndCustomer(user);
    expect(screen.getByRole("navigation", { name: "Tracker import progress" })).toBeTruthy();
  });

  it("computes sample values once per sheet, not on every render", async () => {
    const user = userEvent.setup();
    const sampler = vi.fn(realSampler());
    render(
      <TrackerImportWizard
        open
        onClose={vi.fn()}
        businessId={biz.id}
        repos={repos}
        sampler={sampler}
      />,
    );
    await pickFileAndCustomer(user);
    const afterPick = sampler.mock.calls.length;
    expect(afterPick).toBe(3); // one call per sheet of the workbook
    await next(user);
    await user.selectOptions(screen.getByLabelText("Billing: Amount column"), "0");
    await user.selectOptions(screen.getByLabelText("Year"), "all");
    expect(sampler.mock.calls.length).toBe(afterPick);
  });

  it("offers years found only in text dates", async () => {
    const user = userEvent.setup();
    const textOnly = sheet("Billing", [
      ["Invoice Date", "Amount", "Invoice #"],
      ["2019-05-04", 100, "INV-1"],
      ["3/4/2018", 200, "INV-2"],
    ]);
    bridge.readTrackerWorkbook.mockResolvedValue({
      fileSha256: "0".repeat(64),
      sheets: [textOnly],
    });
    renderWizard();
    await pickFileAndCustomer(user);
    await next(user);
    const year = screen.getByLabelText("Year");
    expect(within(year).getByRole("option", { name: "2019" })).toBeTruthy();
    expect(within(year).getByRole("option", { name: "2018" })).toBeTruthy();
  });

  it("shows only the row count in the rows column", async () => {
    const user = userEvent.setup();
    renderWizard();
    await user.click(await screen.findByRole("button", { name: /Choose \.xlsx file/ }));
    const sheets = await screen.findByRole("table", { name: "Workbook sheets" });
    const billing = within(sheets).getByText("Billing").closest("tr") as HTMLElement;
    const cells = within(billing).getAllByRole("cell");
    const expected = detectTrackerSheets(workbook()).find((r) => r.name === "Billing")!;
    expect(expected.candidate_rows).toBeGreaterThan(0);
    expect(cells[3].textContent).toBe(String(expected.candidate_rows));
  });
});
