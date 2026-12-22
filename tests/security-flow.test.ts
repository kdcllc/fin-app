// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { SecurityStatus } from "../src/book-security";

const m = vi.hoisted(() => ({
  securityStatus: vi.fn(),
  unlockWithDevice: vi.fn(),
  reportActivity: vi.fn(),
}));

vi.mock("../src/book-security", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/book-security")>()),
  ...m,
}));

import { ensureUnlocked, lockReasonText } from "../src/pages/security/security-flow";
import { ACTIVITY_THROTTLE_MS, useIdleActivity } from "../src/pages/security/use-idle-activity";
import { normalizeIdleLockMinutes } from "../src/settings";

function status(patch: Partial<SecurityStatus>): SecurityStatus {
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

describe("ensureUnlocked", () => {
  beforeEach(() => {
    m.securityStatus.mockReset();
    m.unlockWithDevice.mockReset();
  });

  it("opens a plain book without touching the device unlock", async () => {
    m.securityStatus.mockResolvedValue(status({ encrypted: false }));
    expect(await ensureUnlocked("/tmp/a/fin-app.db")).toBe("open");
    expect(m.securityStatus).toHaveBeenCalledWith("/tmp/a/fin-app.db");
    expect(m.unlockWithDevice).not.toHaveBeenCalled();
  });

  it("opens an already unlocked book", async () => {
    m.securityStatus.mockResolvedValue(status({ unlocked: true }));
    expect(await ensureUnlocked("/tmp/a/fin-app.db")).toBe("open");
    expect(m.unlockWithDevice).not.toHaveBeenCalled();
  });

  it("opens after a device unlock", async () => {
    m.securityStatus.mockResolvedValue(status({ deviceRemembered: true }));
    m.unlockWithDevice.mockResolvedValue({ bookId: "book-1", mustSetNewPassphrase: false });
    expect(await ensureUnlocked("/tmp/a/fin-app.db")).toBe("open");
    expect(m.unlockWithDevice).toHaveBeenCalledWith("/tmp/a/fin-app.db");
  });

  it("needs unlock when this computer does not remember the book", async () => {
    m.securityStatus.mockResolvedValue(status({}));
    m.unlockWithDevice.mockResolvedValue(null);
    expect(await ensureUnlocked("/tmp/a/fin-app.db")).toBe("needs-unlock");
  });

  it("needs unlock when the device unlock fails", async () => {
    m.securityStatus.mockResolvedValue(status({}));
    m.unlockWithDevice.mockRejectedValue({ kind: "keychain", message: "no store" });
    expect(await ensureUnlocked("/tmp/a/fin-app.db")).toBe("needs-unlock");
  });

  it("tries the open when the status cannot be read", async () => {
    m.securityStatus.mockRejectedValue(new Error("backend down"));
    expect(await ensureUnlocked("/tmp/a/fin-app.db")).toBe("open");
  });
});

describe("lockReasonText", () => {
  it("says why the book locked in one line", () => {
    expect(lockReasonText("idle", 15)).toBe("Locked after 15 minutes without activity");
    expect(lockReasonText("idle", 1)).toBe("Locked after 1 minute without activity");
    expect(lockReasonText("os_lock", 15)).toMatch(/computer was locked/);
    expect(lockReasonText("sleep", 15)).toMatch(/went to sleep/);
    expect(lockReasonText("manual", 15)).toBe("Locked");
  });
});

describe("normalizeIdleLockMinutes", () => {
  it("keeps allowed values and reads anything else as 15", () => {
    for (const ok of [0, 1, 5, 15, 30, 60]) expect(normalizeIdleLockMinutes(ok)).toBe(ok);
    for (const bad of [2, -1, 61, 15.5, "15", null, undefined]) {
      expect(normalizeIdleLockMinutes(bad)).toBe(15);
    }
  });
});

describe("useIdleActivity", () => {
  let now = 1_000_000;
  beforeEach(() => {
    m.reportActivity.mockReset();
    m.reportActivity.mockResolvedValue(undefined);
    now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports activity at most once per 30 seconds and stops on unmount", () => {
    const { unmount } = renderHook(() => useIdleActivity(true));
    act(() => {
      window.dispatchEvent(new Event("pointermove"));
      window.dispatchEvent(new Event("keydown"));
      window.dispatchEvent(new Event("wheel"));
    });
    expect(m.reportActivity).toHaveBeenCalledTimes(1);
    now += ACTIVITY_THROTTLE_MS - 1;
    act(() => window.dispatchEvent(new Event("keydown")));
    expect(m.reportActivity).toHaveBeenCalledTimes(1);
    now += 1;
    act(() => window.dispatchEvent(new Event("keydown")));
    expect(m.reportActivity).toHaveBeenCalledTimes(2);
    unmount();
    now += ACTIVITY_THROTTLE_MS * 2;
    window.dispatchEvent(new Event("keydown"));
    expect(m.reportActivity).toHaveBeenCalledTimes(2);
  });

  it("does nothing while no book is open", () => {
    renderHook(() => useIdleActivity(false));
    window.dispatchEvent(new Event("keydown"));
    expect(m.reportActivity).not.toHaveBeenCalled();
  });
});
