// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { AppSettings } from "../src/settings";
import type { Database, Repositories } from "../src/core";
import type { SharedBookStatus } from "../src/shared-book";
import { BookReadOnlyContext, useBookReadOnly } from "../src/book-access";

// A full App mount is slow under full-suite load.
vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 10_000 });

const reposStub = {
  chat: { listConversations: vi.fn(async () => []) },
  ledger: { listAccounts: vi.fn(async () => []) },
} as unknown as Repositories;
const dbStub = {} as Database;
const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async () => undefined);
let persistedSettings: AppSettings;

vi.mock("../src/book", () => ({
  BOOK_FILE_NAME: "fin-app.db",
  openBook: async () => ({ db: dbStub, repos: reposStub }),
}));
vi.mock("../src/backup", () => ({
  runScheduledBackupIfDue: async () => ({ status: "skipped", reason: "disabled" }),
}));
vi.mock("../src/updater", () => ({
  checkForUpdate: async () => ({ status: "up-to-date" }),
}));
vi.mock("../src/statement-archive-renames", () => ({
  startStatementArchiveRenames: () => ({}),
}));
vi.mock("../src/settings", () => ({
  loadSettings: async () => ({ ...persistedSettings }),
  updateSettings: async (patch: Partial<AppSettings>) => {
    persistedSettings = { ...persistedSettings, ...patch };
    return { ...persistedSettings };
  },
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => {}, destroy: async () => {} }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: async () => null }));
vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: async () => "/home/test/.config/fin-app/",
  join: async (a: string, b: string) => `${a}/${b}`,
}));
vi.mock("../src/pages/SettingsPage", () => ({
  SettingsPage: () => <h1>Settings</h1>,
}));
vi.mock("../src/pages/DashboardPage", async () => {
  const { useBookReadOnly: useRo } = await import("../src/book-access");
  return {
    DashboardPage: () => <p data-testid="probe">{useRo() ? "read-only" : "writable"}</p>,
  };
});

function localStatus(readOnlyReason: string | null): SharedBookStatus {
  return {
    mode: "local",
    sharedPath: null,
    localPath: null,
    state: null,
    lastWriteBackUnix: null,
    readOnlyReason,
    lockHolder: null,
    lastError: null,
    conflictCopyPath: null,
    conflictCopyReason: null,
  };
}

function Probe() {
  return <p data-testid="probe">{useBookReadOnly() ? "read-only" : "writable"}</p>;
}

describe("BookReadOnlyContext", () => {
  beforeEach(() => {
    persistedSettings = {
      bookPath: "/tmp/fin-app/fin-app.db",
      bookMode: "local",
      lastSharedPath: null,
      defaultYear: null,
      backups: { enabled: true, retention: 20, intervalDays: 7, lastBackupAt: null },
    };
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("is writable without a provider and follows the provided value", () => {
    const { unmount } = render(<Probe />);
    expect(screen.getByTestId("probe").textContent).toBe("writable");
    unmount();
    render(
      <BookReadOnlyContext.Provider value={true}>
        <Probe />
      </BookReadOnlyContext.Provider>,
    );
    expect(screen.getByTestId("probe").textContent).toBe("read-only");
  });

  it("is read-only in the app shell when the local book is read-only", async () => {
    invokeMock.mockImplementation(async (cmd) =>
      cmd === "shared_book_status" ? localStatus("saved by a newer version") : undefined,
    );
    const App = (await import("../src/App")).default;
    render(<App />);
    expect((await screen.findByTestId("probe")).textContent).toBe("read-only");
  });

  it("is writable in the app shell for an ordinary local book", async () => {
    invokeMock.mockImplementation(async (cmd) =>
      cmd === "shared_book_status" ? localStatus(null) : undefined,
    );
    const App = (await import("../src/App")).default;
    render(<App />);
    expect((await screen.findByTestId("probe")).textContent).toBe("writable");
  });
});

describe("BookReadOnlyContext in a shared book", () => {
  const SHARED = "/share/fin-app.db";
  const probeJson = {
    sharedPath: SHARED,
    reachable: true,
    exists: true,
    lock: null,
    lockStale: false,
    lockIsOwnComputer: false,
    local: { kind: "none" },
    hasLocalCopy: false,
    openHere: false,
  };
  const sharedStatus = (patch: Partial<SharedBookStatus>): SharedBookStatus => ({
    ...localStatus(null),
    mode: "shared",
    sharedPath: SHARED,
    localPath: "/local/copy.db",
    state: "saved",
    ...patch,
  });

  beforeEach(() => {
    persistedSettings = {
      bookPath: SHARED,
      bookMode: "shared",
      lastSharedPath: null,
      defaultYear: null,
      backups: { enabled: false, retention: 20, intervalDays: 7, lastBackupAt: null },
    };
    invokeMock.mockReset();
  });
  afterEach(() => cleanup());

  function drive(opened: SharedBookStatus, saved?: SharedBookStatus) {
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === "shared_book_probe") return probeJson;
      if (cmd === "shared_book_open") return { localPath: "/local/copy.db", status: opened };
      if (cmd === "shared_book_save") return saved ?? opened;
      return undefined;
    });
  }

  it("is read-only when the shared book opens read-only", async () => {
    drive(sharedStatus({ state: "read_only", readOnlyReason: "in use elsewhere" }));
    const App = (await import("../src/App")).default;
    render(<App />);
    expect((await screen.findByTestId("probe")).textContent).toBe("read-only");
  });

  it("is writable for a writable shared book", async () => {
    drive(sharedStatus({}));
    const App = (await import("../src/App")).default;
    render(<App />);
    expect((await screen.findByTestId("probe")).textContent).toBe("writable");
  });

  it("turns read-only live when the status bar reports a lost lock", async () => {
    drive(sharedStatus({}), sharedStatus({ state: "lock_lost" }));
    const App = (await import("../src/App")).default;
    render(<App />);
    expect((await screen.findByTestId("probe")).textContent).toBe("writable");
    fireEvent.click(screen.getByRole("button", { name: "Save to share" }));
    await waitFor(() => expect(screen.getByTestId("probe").textContent).toBe("read-only"));
  });
});

describe("SharedStatusBar onStatusChange", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  const shared = (patch: Partial<SharedBookStatus>): SharedBookStatus => ({
    ...localStatus(null),
    mode: "shared",
    sharedPath: "/share/fin-app.db",
    localPath: "/local/copy.db",
    state: "saved",
    ...patch,
  });

  it("reports each polled and each saved status, and works without the prop", async () => {
    vi.useFakeTimers();
    const { SharedStatusBar } = await import("../src/SharedStatusBar");
    const { STATUS_POLL_MS } = await import("../src/shared-book-status");
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(shared({ state: "lock_lost" }));
    const seen: SharedBookStatus[] = [];
    const { unmount } = render(
      <SharedStatusBar initialStatus={shared({})} onStatusChange={(s) => seen.push(s)} />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STATUS_POLL_MS);
    });
    expect(seen.map((s) => s.state)).toEqual(["lock_lost"]);
    unmount();

    invokeMock.mockResolvedValue(shared({ state: "unsaved" }));
    const saved: SharedBookStatus[] = [];
    render(<SharedStatusBar initialStatus={shared({})} onStatusChange={(s) => saved.push(s)} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save to share" }));
    });
    expect(saved.map((s) => s.state)).toEqual(["unsaved"]);
    cleanup();

    render(<SharedStatusBar initialStatus={shared({})} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save to share" }));
    });
    expect(screen.getByText("Shared · unsaved changes")).toBeTruthy();
  });
});
