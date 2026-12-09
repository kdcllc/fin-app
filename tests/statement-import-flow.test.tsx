// @vitest-environment jsdom
/**
 * App-level statement import flow over a real temp book (better-sqlite3 + production migrations):
 * Statements nav -> choose file -> review -> Import n lines -> success -> Reconcile -> prefill.
 * The file dialog returns a fixture path and the Rust file read returns the fixture bytes.
 */
import React from "react";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../src/settings";
import { openTestDb, type TestDb } from "./support/test-db";

const FIXTURE = "tests/fixtures/statements/e2e/checking-jan.ofx";
const DIALOG_PATH = "/home/test/Downloads/checking-jan.ofx";

let t: TestDb;
let persistedSettings: AppSettings;
const dialogOpenMock = vi.fn<(options?: unknown) => Promise<string | null>>(async () => null);
const readStatementFileMock = vi.fn<(path: string) => Promise<Uint8Array>>(
  async () => new Uint8Array(),
);

vi.mock("../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: async () => ({ db: t.db, repos: t.repos }),
}));
vi.mock("../src/backup", () => ({
  backupNow: vi.fn(async () => ({})),
  listBackups: vi.fn(async () => []),
  restoreBackup: vi.fn(async () => {}),
  runScheduledBackupIfDue: vi.fn(async () => ({ status: "skipped", reason: "disabled" })),
}));
vi.mock("../src/settings", () => ({
  DEFAULT_BACKUPS: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  loadSettings: async () => ({ ...persistedSettings, backups: { ...persistedSettings.backups } }),
  updateSettings: async (patch: Partial<AppSettings>) => {
    persistedSettings = { ...persistedSettings, ...patch };
    return { ...persistedSettings };
  },
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (options?: unknown) => dialogOpenMock(options),
}));
vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: async () => "/home/test/.config/fin-app/",
  join: async (a: string, b: string) => `${a}/${b}`,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(async () => {}) }));
vi.mock("../src/statement-file", () => ({
  readStatementFile: (path: string) => readStatementFileMock(path),
}));
vi.mock("../src/pages/PaymentsPage", () => ({
  PaymentsPage: () => (
    <section className="page">
      <h1>Payments</h1>
    </section>
  ),
}));
vi.mock("../src/pages/ReportsPage", () => ({
  ReportsPage: () => (
    <section className="page">
      <h1>Reports</h1>
    </section>
  ),
}));

import App from "../src/App";

async function sys(role: "root_asset" | "root_expense") {
  const a = await t.repos.ledger.getSystemAccount(role);
  if (a === null) throw new Error(role);
  return a;
}

vi.mock("../src/import-archive", () => ({
  archiveImportFile: vi.fn(async () => ({
    archivedPath: "/archive/statements/file",
    sha256: "a".repeat(64),
    deduplicated: false,
  })),
}));

describe("statement import flow", () => {
  beforeEach(async () => {
    t = openTestDb();
    persistedSettings = {
      bookPath: "/tmp/fin-app/fin-app.db",
      bookMode: "local",
      defaultYear: null,
      backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
    };
    await t.repos.ledger.insertAccount({
      name: "Checking",
      type: "ASSET",
      subtype: "bank",
      parent_id: (await sys("root_asset")).id,
    });
    const groceries = await t.repos.ledger.insertAccount({
      name: "Groceries",
      type: "EXPENSE",
      parent_id: (await sys("root_expense")).id,
    });
    await t.db.execute("INSERT INTO payees (name, default_category_id) VALUES (?, ?)", [
      "Corner Grocer",
      groceries.id,
    ]);
    dialogOpenMock.mockReset();
    dialogOpenMock.mockResolvedValue(DIALOG_PATH);
    readStatementFileMock.mockReset();
    readStatementFileMock.mockImplementation(async () => new Uint8Array(readFileSync(FIXTURE)));
  });

  afterEach(() => {
    cleanup();
    t.close();
  });

  it("imports a January OFX statement and continues into a prefilled Reconcile", async () => {
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });

    await user.click(screen.getByRole("button", { name: "Statements" }));
    await screen.findByRole("heading", { level: 1, name: "Statements" });
    expect(await screen.findByText("No statements imported yet.")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Choose statement file…" }));
    await screen.findByText("checking-jan.ofx");
    expect(readStatementFileMock).toHaveBeenCalledWith(DIALOG_PATH);

    // No account is known for this statement yet: choose it, then review.
    const review = screen.getByRole("button", { name: "Review" }) as HTMLButtonElement;
    expect(review.disabled).toBe(true);
    await user.selectOptions(screen.getByLabelText("Account"), "Checking");
    await user.click(review);

    await screen.findByText("5 new, 0 matching, 0 already imported, 0 skipped before, 0 not read");
    const body = document.querySelector(".statements-lines tbody") as HTMLElement;
    expect(within(body).getAllByRole("row")).toHaveLength(5);
    expect(within(body).getByText("-$45.67")).toBeTruthy();
    expect(within(body).getByText("$2,500.00")).toBeTruthy();
    expect(within(body).getByDisplayValue("Corner Grocer")).toBeTruthy();
    expect(
      (within(body).getByLabelText("Counterpart for line 1") as HTMLSelectElement)
        .selectedOptions[0].text,
    ).toBe("Groceries");
    expect(within(body).getByText("(payee default)")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Import 5 lines" }));
    await screen.findByText("Imported 5, linked 0, skipped 0, not read 0.");

    const stored = await t.db.select<{ n: number; total: number }>(
      `SELECT COUNT(*) AS n, SUM(s.amount_cents) AS total FROM splits s
         JOIN accounts a ON a.id = s.account_id WHERE a.name = 'Checking'`,
    );
    expect(stored[0]).toEqual({ n: 5, total: 224433 });
    expect(screen.getByText("checking-jan.ofx", { selector: "td" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Reconcile Checking" }));

    await screen.findByText(
      "Prefilled from statement checking-jan.ofx (balance as of 2024-01-31).",
    );
    await waitFor(() =>
      expect((screen.getByLabelText("Ending balance") as HTMLInputElement).value).toBe("2244.33"),
    );
    expect((screen.getByLabelText("Statement date") as HTMLInputElement).value).toBe("2024-01-31");
  });

  it("does not offer Reconcile or import anything when the dialog is cancelled", async () => {
    dialogOpenMock.mockResolvedValue(null);
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    await user.click(screen.getByRole("button", { name: "Statements" }));
    await screen.findByRole("heading", { level: 1, name: "Statements" });

    await user.click(screen.getByRole("button", { name: "Choose statement file…" }));

    await waitFor(() => expect(dialogOpenMock).toHaveBeenCalledTimes(1));
    expect(readStatementFileMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Review" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Reconcile/ })).toBeNull();
  });
});
