// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { LockedEvent, SecurityStatus } from "../src/book-security";

const m = vi.hoisted(() => ({
  securityStatus: vi.fn(),
  unlockWithDevice: vi.fn(),
  unlockBook: vi.fn(),
  setNewPassphrase: vi.fn(),
  checkPassphrase: vi.fn(),
  setIdleMinutes: vi.fn(),
  reportActivity: vi.fn(),
  onLocked: vi.fn(),
}));

vi.mock("../src/book-security", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/book-security")>()),
  ...m,
}));

import { UnlockScreen } from "../src/pages/security/UnlockScreen";

function status(patch: Partial<SecurityStatus> = {}): SecurityStatus {
  return {
    encrypted: true,
    headerFound: true,
    bookId: "book-1",
    unlocked: false,
    deviceRemembered: false,
    convenienceCopy: false,
    convenienceEnabled: false,
    idleMinutes: 15,
    ...patch,
  };
}

const PATH = "/tmp/fin-app-test/fin-app.db";
const wrong = { kind: "wrong_secret", message: "wrong secret" };

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.securityStatus.mockResolvedValue(status());
  m.unlockBook.mockResolvedValue({ bookId: "book-1", mustSetNewPassphrase: false });
  m.checkPassphrase.mockImplementation(async (p: string) => ({
    acceptable: p.length >= 8,
    score: p.length >= 12 ? 4 : 2,
    feedback: null,
  }));
  m.setIdleMinutes.mockResolvedValue(undefined);
  m.reportActivity.mockResolvedValue(undefined);
  m.onLocked.mockResolvedValue(() => {});
});
afterEach(cleanup);

describe("UnlockScreen", () => {
  it("clears the field on submit and unlocks with the passphrase and remember flag", async () => {
    const user = userEvent.setup();
    const onUnlocked = vi.fn();
    render(<UnlockScreen path={PATH} onUnlocked={onUnlocked} />);
    const field = screen.getByLabelText(/^Passphrase/) as HTMLInputElement;
    expect(field.type).toBe("password");
    expect(field.autocomplete).toBe("off");
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect((screen.getByLabelText("Remember on this computer") as HTMLInputElement).checked).toBe(
      true,
    );
    await user.type(field, "tulip-garden-77");
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    expect(field.value).toBe("");
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
    expect(m.unlockBook).toHaveBeenCalledWith(
      PATH,
      { kind: "passphrase", secret: "tulip-garden-77" },
      true,
    );
  });

  it("passes remember=false when unchecked", async () => {
    const user = userEvent.setup();
    render(<UnlockScreen path={PATH} onUnlocked={() => {}} />);
    await user.click(screen.getByLabelText("Remember on this computer"));
    await user.type(screen.getByLabelText(/^Passphrase/), "tulip-garden-77{Enter}");
    await waitFor(() => expect(m.unlockBook).toHaveBeenCalled());
    expect(m.unlockBook.mock.calls[0][2]).toBe(false);
  });

  it("reveals the recovery key after three failures and normalizes what is typed", async () => {
    const user = userEvent.setup();
    const onUnlocked = vi.fn();
    m.unlockBook.mockRejectedValue(wrong);
    render(<UnlockScreen path={PATH} onUnlocked={onUnlocked} />);
    for (let i = 0; i < 3; i += 1) {
      expect(screen.queryByRole("button", { name: "Use recovery key" })).toBeNull();
      await user.type(screen.getByLabelText(/^Passphrase/), "nope-nope-nope{Enter}");
      await screen.findByText("That passphrase did not work.");
      await waitFor(() => expect(m.unlockBook).toHaveBeenCalledTimes(i + 1));
    }
    await user.click(await screen.findByRole("button", { name: "Use recovery key" }));
    m.unlockBook.mockResolvedValue({ bookId: "book-1", mustSetNewPassphrase: false });
    await user.type(screen.getByLabelText(/^Recovery key/), "7k2m q9xd-4hta{Enter}");
    await waitFor(() => expect(onUnlocked).toHaveBeenCalled());
    expect(m.unlockBook).toHaveBeenLastCalledWith(
      PATH,
      { kind: "recovery", secret: "7K2MQ9XD4HTA" },
      true,
    );
  });

  it("shows the backend backoff text", async () => {
    const user = userEvent.setup();
    m.unlockBook.mockRejectedValue({
      kind: "wrong_secret",
      message: "Too many tries. Wait 30 seconds and try again.",
    });
    render(<UnlockScreen path={PATH} onUnlocked={() => {}} />);
    await user.type(screen.getByLabelText(/^Passphrase/), "nope-nope-nope{Enter}");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Too many tries. Wait 30 seconds and try again.");
  });

  it("explains a missing key file", async () => {
    const user = userEvent.setup();
    m.unlockBook.mockRejectedValue({ kind: "header_missing", message: "no header" });
    render(<UnlockScreen path={PATH} onUnlocked={() => {}} />);
    await user.type(screen.getByLabelText(/^Passphrase/), "nope-nope-nope{Enter}");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/\.keys.*missing next to this book/);
    expect(alert.textContent).toMatch(/backup|other computer/);
  });

  it("offers the recovery copy only when this computer has one", async () => {
    const user = userEvent.setup();
    const onUnlocked = vi.fn();
    const first = render(<UnlockScreen path={PATH} onUnlocked={onUnlocked} />);
    await waitFor(() => expect(m.securityStatus).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /recovery copy/ })).toBeNull();
    first.unmount();

    m.securityStatus.mockResolvedValue(status({ convenienceCopy: true }));
    render(<UnlockScreen path={PATH} onUnlocked={onUnlocked} />);
    await user.click(
      await screen.findByRole("button", { name: "Use this computer's recovery copy" }),
    );
    await waitFor(() => expect(onUnlocked).toHaveBeenCalled());
    expect(m.unlockBook).toHaveBeenCalledWith(PATH, { kind: "convenience" }, true);
  });

  it("blocks on a new passphrase form until it is saved", async () => {
    const user = userEvent.setup();
    const onUnlocked = vi.fn();
    m.unlockBook.mockResolvedValue({ bookId: "book-1", mustSetNewPassphrase: true });
    m.setNewPassphrase.mockResolvedValue(undefined);
    render(<UnlockScreen path={PATH} onUnlocked={onUnlocked} />);
    await user.type(screen.getByLabelText(/^Passphrase/), "x{Enter}");
    await screen.findByRole("heading", { name: "Choose a new passphrase" });
    expect(onUnlocked).not.toHaveBeenCalled();
    const save = screen.getByRole("button", { name: "Save new passphrase" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await user.type(screen.getByLabelText(/^New passphrase/), "maple-river-2049");
    await user.type(screen.getByLabelText(/^Confirm passphrase/), "maple-river-2048");
    await screen.findByRole("meter", { name: "Passphrase strength" });
    expect(save.disabled).toBe(true);
    await user.clear(screen.getByLabelText(/^Confirm passphrase/));
    await user.type(screen.getByLabelText(/^Confirm passphrase/), "maple-river-2049");
    await waitFor(() => expect(save.disabled).toBe(false));
    await user.click(save);
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1));
    expect(m.setNewPassphrase).toHaveBeenCalledWith("maple-river-2049");
  });

  it("offers Choose another book only when asked to", async () => {
    const user = userEvent.setup();
    const choose = vi.fn();
    const first = render(<UnlockScreen path={PATH} onUnlocked={() => {}} />);
    expect(screen.queryByRole("button", { name: "Choose another book" })).toBeNull();
    first.unmount();
    render(<UnlockScreen path={PATH} onUnlocked={() => {}} onChooseAnotherBook={choose} />);
    await user.click(screen.getByRole("button", { name: "Choose another book" }));
    expect(choose).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------------------------
// App level: the lock event swaps to the unlock screen and unlocking returns to the same page.

const reposStub = {
  accounts: {},
  agentQueries: {},
  chat: { listConversations: vi.fn(async () => []) },
  changeSets: {},
  pdfLayouts: {},
  taxLines: { list: vi.fn(async () => []), listMappings: vi.fn(async () => []) },
  accountViews: { list: vi.fn(async () => []) },
  categories: {},
  importLog: {},
  ledger: {
    listAccounts: vi.fn(async () => []),
    sumSplitsByAccount: vi.fn(async () => []),
    listReconcileSummaries: vi.fn(async () => []),
  },
  payees: { list: vi.fn(async () => []) },
  payments: { list: vi.fn(async () => []) },
  recurringBills: {
    list: vi.fn(async () => []),
    listSuggestionDismissals: vi.fn(async () => []),
  },
  statements: {
    latestStatementBalance: vi.fn(async () => null),
    listImports: vi.fn(async () => []),
  },
  batch: vi.fn(async () => []),
  withTransaction: vi.fn(async (work: (r: unknown) => Promise<unknown>) => work(reposStub)),
};
const openBookMock = vi.fn<(path: string) => Promise<{ db: object; repos: object }>>(async () => ({
  db: {},
  repos: reposStub,
}));
const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async () => undefined);

vi.mock("../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: (path: string) => openBookMock(path),
}));
vi.mock("../src/statement-archive-renames", () => ({ startStatementArchiveRenames: vi.fn() }));
vi.mock("../src/backup", () => ({
  backupNow: vi.fn(),
  listBackups: vi.fn(async () => []),
  restoreBackup: vi.fn(),
  runScheduledBackupIfDue: vi.fn(async () => ({ status: "skipped", reason: "disabled" })),
}));
vi.mock("../src/settings", () => ({
  DEFAULT_BACKUPS: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
  IDLE_LOCK_CHOICES: [0, 1, 5, 15, 30, 60],
  loadSettings: async () => ({
    bookPath: "/tmp/fin-app-test/fin-app.db",
    bookMode: "local",
    lastSharedPath: null,
    defaultYear: null,
    backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
    idleLockMinutes: 5,
  }),
  updateSettings: vi.fn(async () => ({})),
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: async () => "/home/test/.config/fin-app/",
  join: async (a: string, b: string) => `${a}/${b}`,
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("../src/pages/ReportsPage", () => ({
  ReportsPage: () => (
    <section className="page">
      <h1>Reports</h1>
    </section>
  ),
}));

import App from "../src/App";

describe("App lock event", () => {
  it("shows the unlock screen on lock, then reopens the same book on the same page", async () => {
    let fire: (event: LockedEvent) => void = () => {};
    m.onLocked.mockImplementation(async (handler: (e: LockedEvent) => void) => {
      fire = handler;
      return () => {};
    });
    m.securityStatus.mockResolvedValue(status({ encrypted: false }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("heading", { level: 1, name: "Dashboard" });
    expect(m.setIdleMinutes).toHaveBeenCalledWith(5);
    await user.click(screen.getByRole("button", { name: "Reports" }));
    await screen.findByRole("heading", { level: 1, name: "Reports" });
    openBookMock.mockClear();

    m.securityStatus.mockResolvedValue(status());
    act(() => fire({ reason: "idle" }));
    await screen.findByRole("heading", { name: "Unlock your book" });
    expect(screen.getByText("Locked after 5 minutes without activity")).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: "Reports" })).toBeNull();
    expect(openBookMock).not.toHaveBeenCalled();

    m.securityStatus.mockResolvedValue(status({ unlocked: true }));
    await user.type(screen.getByLabelText(/^Passphrase/), "tulip-garden-77{Enter}");
    await screen.findByRole("heading", { level: 1, name: "Reports" });
    expect(openBookMock).toHaveBeenCalledWith("/tmp/fin-app-test/fin-app.db");
  });
});
