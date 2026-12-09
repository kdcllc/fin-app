// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildTxfExport } from "../src/core/txf";
import { TaxLinesDialog } from "../src/pages/accounts/TaxLinesDialog";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
let bank: number;

async function root(role: string): Promise<number> {
  const rows = await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [
    role,
  ]);
  return rows[0].id;
}
async function account(name: string, type: "INCOME" | "EXPENSE", code: string): Promise<number> {
  const parent = await root(type === "INCOME" ? "root_income" : "root_expense");
  const id = (
    await t.db.execute("INSERT INTO accounts (name, type, parent_id) VALUES (?, ?, ?)", [
      name,
      type,
      parent,
    ])
  ).lastInsertId;
  await t.db.execute(
    "INSERT INTO account_tax_lines (account_id, tax_line_id) VALUES (?, (SELECT id FROM tax_lines WHERE code = ?))",
    [id, code],
  );
  return id;
}
async function post(accountId: number, date: string, cents: number): Promise<void> {
  const tx = await t.db.execute("INSERT INTO transactions (date) VALUES (?)", [date]);
  await t.db.execute(
    "INSERT INTO splits (transaction_id, account_id, amount_cents) VALUES (?, ?, ?), (?, ?, ?)",
    [tx.lastInsertId, accountId, cents, tx.lastInsertId, bank, -cents],
  );
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-01T12:00:00") });
  t = openTestDb();
  bank = (
    await t.db.execute(
      "INSERT INTO accounts (name, type, subtype, parent_id) VALUES ('Checking', 'ASSET', 'bank', (SELECT id FROM accounts WHERE system_role = 'root_asset'))",
    )
  ).lastInsertId;
  const salary = await account("Salary", "INCOME", "W2_WAGES");
  await post(salary, "2025-01-01", -500000);
  await post(salary, "2025-12-31", -250050);
  await post(salary, "2024-12-31", -111100);
  const doctor = await account("Doctor", "EXPENSE", "SCH_A_MEDICAL");
  await post(doctor, "2025-03-15", 12345);
  await t.db.execute("UPDATE tax_lines SET txf_code = NULL WHERE code = 'SCH_C_OFFICE'");
  const office = await account("Office", "EXPENSE", "SCH_C_OFFICE");
  await post(office, "2025-05-06", 777);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  t.close();
});

function renderDialog() {
  return render(
    <TaxLinesDialog
      rows={[]}
      accountsById={new Map()}
      unavailable={null}
      onClose={() => {}}
      repos={t.repos}
    />,
  );
}

describe("TXF export dialog", () => {
  it("opens from the Tax lines dialog with default year and mode", async () => {
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole("button", { name: "Export TXF…" }));
    const year = (await screen.findByLabelText("Tax year")) as HTMLSelectElement;
    await waitFor(() => expect(year.value).toBe("2025"));
    expect(Array.from(year.options).map((o) => o.value)).toEqual(["2025", "2024"]);
    expect((screen.getByLabelText(/Summary/) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Detail/) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(/TXF is accepted by TurboTax and H&R Block/)).toBeTruthy();
  });

  it.each([
    ["2025-06-01T12:00:00", "2024", "1 record"],
    ["2024-06-01T12:00:00", "2025", "2 records"],
  ])(
    "today %s defaults the tax year to %s (previous year if present, else newest)",
    async (now, want, records) => {
      vi.setSystemTime(new Date(now));
      const user = userEvent.setup();
      renderDialog();
      await user.click(screen.getByRole("button", { name: "Export TXF…" }));
      const year = (await screen.findByLabelText("Tax year")) as HTMLSelectElement;
      expect(await screen.findByText(records)).toBeTruthy();
      expect(year.value).toBe(want);
    },
  );

  it("previews totals per tax line and skipped lines", async () => {
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole("button", { name: "Export TXF…" }));
    const table = await screen.findByRole("table", { name: "TXF totals" });
    expect(within(table).getByText("$7,500.50")).toBeTruthy();
    expect(within(table).getByText("-$123.45")).toBeTruthy();
    expect(screen.getByText("2 records")).toBeTruthy();
    const skipped = screen.getByRole("list", { name: "Skipped tax lines" });
    expect(within(skipped).getByText(/no TXF code/)).toBeTruthy();
  });

  it("detail mode changes the record count", async () => {
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole("button", { name: "Export TXF…" }));
    await screen.findByText("2 records");
    await user.click(screen.getByLabelText(/Detail/));
    expect(await screen.findByText("3 records")).toBeTruthy();
  });

  it("cancelling the save dialog writes nothing", async () => {
    const user = userEvent.setup();
    const pickSavePath = vi.fn().mockResolvedValue(null);
    const writeFile = vi.fn();
    const { TxfExportDialog } = await import("../src/pages/accounts/TxfExportDialog");
    render(
      <TxfExportDialog
        repos={t.repos}
        onClose={() => {}}
        pickSavePath={pickSavePath}
        writeFile={writeFile}
      />,
    );
    await screen.findByText("2 records");
    await user.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() => expect(pickSavePath).toHaveBeenCalledWith("fin-app-2025-summary.txf"));
    expect(writeFile).not.toHaveBeenCalled();
    expect(screen.queryByText(/Saved/)).toBeNull();
  });

  it("writes the exact buildTxfExport text to the chosen path", async () => {
    const user = userEvent.setup();
    const pickSavePath = vi.fn().mockResolvedValue("/tmp/out/taxes.txf");
    const writeFile = vi.fn().mockResolvedValue(undefined);
    const { TxfExportDialog } = await import("../src/pages/accounts/TxfExportDialog");
    render(
      <TxfExportDialog
        repos={t.repos}
        onClose={() => {}}
        pickSavePath={pickSavePath}
        writeFile={writeFile}
      />,
    );
    await screen.findByText("2 records");
    await user.click(screen.getByRole("button", { name: "Export" }));
    expect(await screen.findByText("Saved taxes.txf")).toBeTruthy();
    const expected = await buildTxfExport(t.repos, {
      tax_year: 2025,
      mode: "summary",
      generated_on: "2026-06-01",
    });
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile).toHaveBeenCalledWith("/tmp/out/taxes.txf", expected.text);
  });

  it("shows the write error", async () => {
    const user = userEvent.setup();
    const { TxfExportDialog } = await import("../src/pages/accounts/TxfExportDialog");
    render(
      <TxfExportDialog
        repos={t.repos}
        onClose={() => {}}
        pickSavePath={vi.fn().mockResolvedValue("/tmp/out/x.txf")}
        writeFile={vi.fn().mockRejectedValue(new Error("disk full"))}
      />,
    );
    await screen.findByText("2 records");
    await user.click(screen.getByRole("button", { name: "Export" }));
    expect((await screen.findByRole("alert")).textContent).toContain("disk full");
    expect(screen.queryByText(/Saved/)).toBeNull();
  });

  it("disables export for a year with nothing to export", async () => {
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByRole("button", { name: "Export TXF…" }));
    await screen.findByText("2 records");
    await user.selectOptions(screen.getByLabelText("Tax year"), "2024");
    expect(await screen.findByText("1 record")).toBeTruthy();
    await t.db.execute(
      "DELETE FROM splits WHERE transaction_id IN (SELECT id FROM transactions WHERE date LIKE '2024%')",
    );
    await user.selectOptions(screen.getByLabelText("Tax year"), "2025");
    await user.selectOptions(screen.getByLabelText("Tax year"), "2024");
    expect(await screen.findByText("Nothing to export for 2024")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Export" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});
