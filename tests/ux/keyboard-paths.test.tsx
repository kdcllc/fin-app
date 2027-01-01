// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockTaking } from "../support/typed-mock";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppSettings } from "../../src/settings";
import type { LedgerAccount } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

let t: TestDb;
let checking: LedgerAccount;
let groceries: LedgerAccount;

const openBookMock = mockTaking<[string]>()(async () => ({ db: t.db, repos: t.repos }));
const settingsValue: AppSettings = {
  bookPath: "/tmp/fin-app/fin-app.db",
  bookMode: "local",
  lastSharedPath: null,
  defaultYear: null,
  backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
};

vi.mock("echarts", () => ({
  init: vi.fn(() => ({
    setOption: vi.fn(),
    dispose: vi.fn(),
    resize: vi.fn(),
    getDataURL: vi.fn(() => "data:image/png;base64,AA=="),
  })),
}));
vi.mock("../../src/book", () => ({ openBook: (path: string) => openBookMock(path) }));
vi.mock("../../src/backup", () => ({
  runScheduledBackupIfDue: vi.fn(async () => ({ status: "skipped", reason: "disabled" })),
}));
vi.mock("../../src/updater", () => ({
  checkForUpdate: vi.fn(async () => ({ status: "up-to-date" })),
}));
vi.mock("../../src/settings", () => ({
  loadSettings: vi.fn(async () => ({ ...settingsValue })),
  updateSettings: vi.fn(async (patch: Partial<AppSettings>) => ({ ...settingsValue, ...patch })),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));

import App from "../../src/App";

beforeEach(async () => {
  t = openTestDb();
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  const expense = await t.repos.ledger.getSystemAccount("root_expense");
  if (root === null || expense === null) throw new Error("missing system roots");
  checking = await t.repos.ledger.insertAccount({
    name: "Checking K",
    type: "ASSET",
    subtype: "bank",
    parent_id: root.id,
  });
  groceries = await t.repos.ledger.insertAccount({
    name: "Groceries K",
    type: "EXPENSE",
    parent_id: expense.id,
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

// Mounting the whole App is slow on a loaded runner, so the test and every wait carry explicit,
// generous limits instead of the 5 s test and 1 s waitFor defaults it used to race.
const TEST_TIMEOUT_MS = 30_000;
const WAIT = { timeout: 10_000 };

describe("keyboard paths through App", () => {
  it(
    "Ctrl+K, type an account, Enter opens its register; Tab+Enter posts; Ctrl+W closes the tab",
    async () => {
      const user = userEvent.setup();
      render(<App />);
      await screen.findByRole("heading", { level: 1, name: "Dashboard" }, WAIT);
      expect(screen.queryByRole("tab", { name: "Checking K" })).toBeNull();

      // 1. palette
      await user.keyboard("{Control>}k{/Control}");
      const dialog = await screen.findByRole("dialog", {}, WAIT);
      const palette = within(dialog).getByRole("combobox");
      await user.type(palette, "Checking K");
      await user.keyboard("{Enter}");

      // account register tab is open and selected
      const tab = await screen.findByRole("tab", { name: "Checking K" }, WAIT);
      expect(tab.getAttribute("aria-selected")).toBe("true");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), WAIT);
      expect(screen.getAllByRole("tab")).toHaveLength(2);

      // 2. blank row: Tab through cells, Enter posts a two-split transaction
      const description = await screen.findByRole("combobox", { name: "New description" }, WAIT);
      await user.click(description);
      await user.keyboard("Corner Shop{Tab}Snack{Tab}Groceries K{Tab}");
      expect(document.activeElement).toBe(screen.getByLabelText("New deposit"));
      await user.keyboard("{Tab}12.34");
      expect(document.activeElement).toBe(screen.getByLabelText("New withdrawal"));
      await user.keyboard("{Enter}");

      await waitFor(async () => {
        const sums = await t.repos.ledger.sumSplitsByAccount();
        expect(sums.find((s) => s.account_id === checking.id)?.balance_cents).toBe(-1234);
      }, WAIT);
      const sums = await t.repos.ledger.sumSplitsByAccount();
      expect(sums.find((s) => s.account_id === groceries.id)?.balance_cents).toBe(1234);
      expect((screen.getByLabelText("New withdrawal") as HTMLInputElement).value).toBe("");

      // 3. Ctrl+W closes the register tab and returns to the pinned page
      await user.keyboard("{Control>}w{/Control}");
      await waitFor(
        () => expect(screen.queryByRole("tab", { name: "Checking K" })).toBeNull(),
        WAIT,
      );
      expect(screen.getAllByRole("tab")).toHaveLength(1);
      expect(
        within(screen.getByRole("main")).getByRole("heading", { level: 1, name: "Dashboard" }),
      ).toBeTruthy();
    },
    TEST_TIMEOUT_MS,
  );
});
