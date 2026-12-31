// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { LedgerAccount } from "../src/core";
import { AccountsPage } from "../src/pages/AccountsPage";
import { openTestDb, type TestDb } from "./support/test-db";

const lib = vi.hoisted(() => ({
  storeStatementFile: vi.fn(),
  guessMonthForFile: vi.fn(),
  revealStatementFile: vi.fn(),
  registerImportedStatement: vi.fn(),
  syncAccountStatements: vi.fn(),
}));
const openMock = vi.hoisted(() => vi.fn());
vi.mock("../src/statement-library", () => lib);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openMock, save: vi.fn() }));
vi.mock("../src/import-archive", () => ({
  deleteStatementFiles: vi.fn(() => Promise.resolve([])),
}));
vi.mock("../src/file-drop", () => ({ useFileDrop: () => false }));
vi.mock("../src/pdf-file", () => ({
  tauriPdfPort: { renderPage: vi.fn(() => Promise.resolve(new Uint8Array([1]))) },
}));

let t: TestDb;
let checking: LedgerAccount;
const Y = new Date().getFullYear() - 1;

beforeEach(async () => {
  window.localStorage.clear();
  Object.values(lib).forEach((f) => f.mockReset());
  openMock.mockReset();
  lib.syncAccountStatements.mockResolvedValue({
    fromImports: 0,
    fromFolder: 0,
    monthsFilled: 0,
    failed: 0,
  });
  t = openTestDb();
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  checking = await t.repos.ledger.insertAccount({
    name: "Example Checking",
    type: "ASSET",
    subtype: "bank",
    parent_id: root.id,
  });
});
afterEach(() => {
  cleanup();
  t.close();
});

describe("Accounts -> Statements -> upload three -> review -> store -> grid", () => {
  it("shows three stored months with the gap between them after correcting one guess", async () => {
    const user = userEvent.setup();
    openMock.mockResolvedValue([
      "/in/example-bank-a.pdf",
      "/in/example-bank-b.pdf",
      "/in/example-bank-c.csv",
    ]);
    lib.guessMonthForFile.mockImplementation((p: string) =>
      Promise.resolve(
        p.endsWith("a.pdf")
          ? { month: `${Y}-01`, basis: "text" }
          : p.endsWith("b.pdf")
            ? { month: `${Y}-02`, basis: "text" } // wrong guess, corrected below
            : { month: `${Y}-04`, basis: "filename" },
      ),
    );
    // Store into the real test DB so the grid reads what was actually saved.
    lib.storeStatementFile.mockImplementation(
      (a: { sourcePath: string; accountId: number; month: string | null }) =>
        t.repos.statementLibrary.add({
          accountId: a.accountId,
          periodMonth: a.month,
          archivedPath: `/book${a.sourcePath}`,
          sha256: a.sourcePath.padEnd(64, "x").slice(-64),
          originalName: a.sourcePath.split("/").pop() ?? "f",
          source: "upload",
        }),
    );

    render(<AccountsPage repos={t.repos} onOpenRegister={() => undefined} />);
    await user.click(await screen.findByText("Example Checking"));
    await user.click(screen.getByRole("button", { name: "Statements" }));
    await screen.findByRole("dialog", { name: "Statements: Example Checking" });
    await user.click(await screen.findByRole("button", { name: "Upload statements" }));

    // Review shows the guesses and where they came from.
    const a = (await screen.findByLabelText("Month of example-bank-a.pdf")) as HTMLInputElement;
    const b = screen.getByLabelText("Month of example-bank-b.pdf") as HTMLInputElement;
    const c = screen.getByLabelText("Month of example-bank-c.csv") as HTMLInputElement;
    expect([a.value, b.value, c.value]).toEqual([`${Y}-01`, `${Y}-02`, `${Y}-04`]);
    expect(screen.getAllByText("from statement text")).toHaveLength(2);
    expect(screen.getByText("from file name")).toBeTruthy();

    // Correct the second month: February -> March.
    await user.clear(b);
    await user.type(b, `${Y}-03`);

    await user.click(screen.getByRole("button", { name: "Store 3 statements" }));
    await waitFor(() => expect(lib.storeStatementFile).toHaveBeenCalledTimes(3));

    const stored = (await screen.findAllByRole("button", { name: /: stored statement$/ })).map(
      (el) => el.getAttribute("aria-label"),
    );
    expect(stored).toEqual(
      expect.arrayContaining([
        `January ${Y}: stored statement`,
        `March ${Y}: stored statement`,
        `April ${Y}: stored statement`,
      ]),
    );
    expect(stored.filter((s) => s?.includes(String(Y)))).toHaveLength(3);
    // The gap between January and March is named.
    const grid = screen.getByRole("group", { name: `Statements ${Y}` });
    expect(within(grid).getByRole("button", { name: `February ${Y}: no statement` })).toBeTruthy();
    // Persisted months match what the grid shows.
    const rows = await t.repos.statementLibrary.listByAccount(checking.id);
    expect(rows.map((r) => r.periodMonth).sort()).toEqual([`${Y}-01`, `${Y}-03`, `${Y}-04`]);
  });
});
