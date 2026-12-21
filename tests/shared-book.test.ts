import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));

const storeMocks = vi.hoisted(() => ({
  get: vi.fn<(key: string) => Promise<unknown>>(),
  set: vi.fn<(key: string, value: unknown) => Promise<void>>(),
  delete: vi.fn<(key: string) => Promise<void>>(),
  save: vi.fn<() => Promise<void>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return storeMocks;
  }),
}));

import { isSqliteLockErrorMessage } from "../src/core/errors";
import { loadSettings, updateSettings } from "../src/settings";
import {
  closeSharedBook,
  describeLockHolder,
  isLockStale,
  moveBookToShared,
  openSharedBook,
  probeSharedBook,
  saveSharedBook,
  sharedBookStatus,
  statusLabel,
  type LockInfo,
  type SharedBookStatus,
} from "../src/shared-book";

function status(overrides: Partial<SharedBookStatus> = {}): SharedBookStatus {
  return {
    mode: "shared",
    sharedPath: "/s/fin-app.db",
    localPath: "/l/fin-app.db",
    state: "saved",
    lastWriteBackUnix: 1000,
    readOnlyReason: null,
    lockHolder: null,
    lastError: null,
    conflictCopyPath: null,
    conflictCopyReason: null,
    ...overrides,
  };
}

function lock(overrides: Partial<LockInfo> = {}): LockInfo {
  return {
    version: 1,
    lockId: "0".repeat(32),
    computer: "OFFICE-PC",
    user: "ana",
    appVersion: "0.4.0",
    pid: 1,
    openedAtUnix: 1000,
    heartbeatAtUnix: 1000,
    ...overrides,
  };
}

describe("bookMode setting", () => {
  beforeEach(() => {
    for (const m of Object.values(storeMocks)) m.mockReset();
    storeMocks.get.mockResolvedValue(null);
  });

  it("defaults to local when absent", async () => {
    expect((await loadSettings()).bookMode).toBe("local");
  });

  it("treats unknown stored values as local", async () => {
    storeMocks.get.mockImplementation(async (key) => (key === "bookMode" ? "cloud" : null));
    expect((await loadSettings()).bookMode).toBe("local");
  });

  it("reads shared", async () => {
    storeMocks.get.mockImplementation(async (key) => (key === "bookMode" ? "shared" : null));
    expect((await loadSettings()).bookMode).toBe("shared");
  });

  it("persists shared and deletes the key for local", async () => {
    await updateSettings({ bookMode: "shared" });
    expect(storeMocks.set).toHaveBeenCalledWith("bookMode", "shared");
    await updateSettings({ bookMode: "local" });
    expect(storeMocks.delete).toHaveBeenCalledWith("bookMode");
  });

  it("does not touch bookMode when not given", async () => {
    await updateSettings({ bookPath: "/x.db" });
    expect(storeMocks.set).not.toHaveBeenCalledWith("bookMode", expect.anything());
    expect(storeMocks.delete).not.toHaveBeenCalledWith("bookMode");
  });
});

describe("invoke wrappers", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
  });

  it("probeSharedBook", async () => {
    await probeSharedBook("/s/fin-app.db");
    expect(invokeMock).toHaveBeenCalledWith("shared_book_probe", { path: "/s/fin-app.db" });
  });

  it("openSharedBook sends recovery null when omitted", async () => {
    await openSharedBook("/s/fin-app.db", "write");
    expect(invokeMock).toHaveBeenCalledWith("shared_book_open", {
      path: "/s/fin-app.db",
      intent: "write",
      recovery: null,
    });
  });

  it("openSharedBook passes recovery", async () => {
    await openSharedBook("/s/fin-app.db", "take_over", "keep_shared");
    expect(invokeMock).toHaveBeenCalledWith("shared_book_open", {
      path: "/s/fin-app.db",
      intent: "take_over",
      recovery: "keep_shared",
    });
  });

  it("status, save, close, move", async () => {
    await sharedBookStatus();
    expect(invokeMock).toHaveBeenLastCalledWith("shared_book_status");
    await saveSharedBook();
    expect(invokeMock).toHaveBeenLastCalledWith("shared_book_save");
    await closeSharedBook();
    expect(invokeMock).toHaveBeenLastCalledWith("shared_book_close");
    await moveBookToShared("/s");
    expect(invokeMock).toHaveBeenLastCalledWith("move_book_to_shared", { targetDir: "/s" });
  });
});

describe("SharedBookStatus conflictCopyReason", () => {
  it("carries both reasons and null", () => {
    const reasons: SharedBookStatus["conflictCopyReason"][] = [
      "unsaved_changes",
      "shared_replaced",
      null,
    ];
    for (const reason of reasons) {
      expect(status({ conflictCopyReason: reason }).conflictCopyReason).toBe(reason);
    }
  });
});

describe("statusLabel", () => {
  const base = 1_000_000;
  const at = (secondsAfter: number) => (base + secondsAfter) * 1000;

  it("local is empty", () => {
    expect(statusLabel(status({ mode: "local", state: null }), at(0))).toBe("");
  });

  it("saved boundaries", () => {
    const s = status({ lastWriteBackUnix: base });
    expect(statusLabel(s, at(0))).toBe("Shared · saved just now");
    expect(statusLabel(s, at(59))).toBe("Shared · saved just now");
    expect(statusLabel(s, at(60))).toBe("Shared · saved 1 min ago");
    expect(statusLabel(s, at(180))).toBe("Shared · saved 3 min ago");
  });

  it("saved without a write-back", () => {
    expect(statusLabel(status({ lastWriteBackUnix: null }), at(0))).toBe("Shared · not saved yet");
  });

  it("other states", () => {
    expect(statusLabel(status({ state: "unsaved" }), 0)).toBe("Shared · unsaved changes");
    expect(
      statusLabel(status({ state: "read_only", readOnlyReason: "locked by OFFICE-PC" }), 0),
    ).toBe("Read-only — locked by OFFICE-PC");
    expect(statusLabel(status({ state: "lock_lost" }), 0)).toBe("Lock lost — read-only");
    expect(statusLabel(status({ state: "share_unreachable" }), 0)).toBe(
      "Share unreachable — working locally",
    );
    expect(statusLabel(status({ state: "conflict" }), 0)).toBe("Conflict — not saved to the share");
  });
});

describe("lock helpers", () => {
  it("isLockStale is false at 600 s and true at 601 s", () => {
    const l = lock({ heartbeatAtUnix: 5000 });
    expect(isLockStale(l, (5000 + 600) * 1000)).toBe(false);
    expect(isLockStale(l, (5000 + 601) * 1000)).toBe(true);
  });

  it("describeLockHolder", () => {
    const l = lock({ openedAtUnix: 1_700_000_000, heartbeatAtUnix: 1_700_000_000 });
    const text = describeLockHolder(l, (1_700_000_000 + 190) * 1000);
    expect(text).toBe(
      `OFFICE-PC (ana), since ${new Date(1_700_000_000 * 1000).toLocaleString()}, last seen 3 min ago`,
    );
  });
});

describe("shared-book error texts", () => {
  it("are never classified as SQLite lock errors", () => {
    const texts = [
      "the book is open read-only: locked by OFFICE-PC",
      "the shared book is in use on OFFICE-PC (ana) since 1700000000",
      "the shared folder cannot be reached: No such file or directory (os error 2)",
      "the shared book changed since it was copied: sha mismatch",
      "this computer no longer holds the shared book lock",
      "the open book is not a shared book",
      "a book already exists at /s/fin-app.db; use Open a shared book instead",
      "the shared book was not found at /s/fin-app.db; check that the shared folder is connected",
    ];
    for (const text of texts) {
      expect(isSqliteLockErrorMessage(text), text).toBe(false);
    }
  });
});
