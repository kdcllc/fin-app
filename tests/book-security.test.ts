import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, listenMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  listenMock:
    vi.fn<(event: string, cb: (e: { payload: unknown }) => void) => Promise<() => void>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));

import {
  LOCKED_EVENT,
  changePassphrase,
  checkPassphrase,
  enableEncryption,
  forgetDevice,
  formatRecoveryKey,
  isBookLockedError,
  lockBook,
  normalizeRecoveryInput,
  onLocked,
  parseCryptoError,
  prepareSetup,
  reportActivity,
  securityStatus,
  setConvenience,
  setIdleMinutes,
  setNewPassphrase,
  unlockBook,
  unlockWithDevice,
} from "../src/book-security";

// Shared with the Rust test `recovery_key_format_and_parsing` (keys.rs).
const VECTOR = "000G-40R4-0M30-E209-185G-R38E-1WQS";

describe("recovery key helpers", () => {
  it("formats the shared vector unchanged", () => {
    expect(formatRecoveryKey(VECTOR.replaceAll("-", ""))).toBe(VECTOR);
  });

  it("normalizes case, spaces, hyphens and look-alikes like Rust", () => {
    const messy = VECTOR.toLowerCase()
      .replaceAll("-", "  ")
      .replaceAll("1", "l")
      .replaceAll("0", "o");
    expect(normalizeRecoveryInput(messy)).toBe(VECTOR.replaceAll("-", ""));
    expect(formatRecoveryKey(messy)).toBe(VECTOR);
    expect(normalizeRecoveryInput("Il Oo")).toBe("1100");
  });

  it("groups partial input", () => {
    expect(formatRecoveryKey("abcde")).toBe("ABCD-E");
    expect(formatRecoveryKey("")).toBe("");
  });
});

describe("error helpers", () => {
  it("recognizes the locked-book error string", () => {
    expect(isBookLockedError("book is encrypted and locked")).toBe(true);
    expect(isBookLockedError(new Error("book is encrypted and locked"))).toBe(true);
    expect(
      isBookLockedError({ kind: "book_locked", message: "book is encrypted and locked" }),
    ).toBe(true);
    expect(isBookLockedError("no book is open; call open_book first")).toBe(false);
    expect(isBookLockedError(null)).toBe(false);
  });

  it("parses crypto errors", () => {
    expect(parseCryptoError({ kind: "wrong_secret", message: "x" })).toEqual({
      kind: "wrong_secret",
      message: "x",
    });
    expect(parseCryptoError("plain string")).toBeNull();
    expect(parseCryptoError({ kind: 3 })).toBeNull();
    expect(parseCryptoError(null)).toBeNull();
  });
});

describe("invoke wrappers use the contract argument names", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    listenMock.mockReset();
  });

  it.each([
    [
      "checkPassphrase",
      () => checkPassphrase("p"),
      "security_check_passphrase",
      { passphrase: "p" },
    ],
    [
      "prepareSetup",
      () => prepareSetup("/b/fin-app.db", "p"),
      "security_prepare_setup",
      { path: "/b/fin-app.db", passphrase: "p" },
    ],
    [
      "enableEncryption",
      () =>
        enableEncryption("s1", ["A", "B"], {
          rememberDevice: true,
          convenienceCopy: false,
          otherComputerConfirmed: true,
        }),
      "security_enable",
      {
        setupId: "s1",
        confirmGroups: ["A", "B"],
        options: { rememberDevice: true, convenienceCopy: false, otherComputerConfirmed: true },
      },
    ],
    ["securityStatus", () => securityStatus("/b"), "security_status", { path: "/b" }],
    [
      "unlockBook",
      () => unlockBook("/b", { kind: "passphrase", secret: "s" }, true),
      "security_unlock",
      { path: "/b", method: { kind: "passphrase", secret: "s" }, remember: true },
    ],
    ["unlockWithDevice", () => unlockWithDevice("/b"), "security_unlock_device", { path: "/b" }],
    [
      "setNewPassphrase",
      () => setNewPassphrase("n"),
      "security_set_new_passphrase",
      { newPassphrase: "n" },
    ],
    [
      "changePassphrase",
      () => changePassphrase("c", "n"),
      "security_change_passphrase",
      { current: "c", newPassphrase: "n" },
    ],
    ["setConvenience", () => setConvenience(true), "security_set_convenience", { enabled: true }],
    ["lockBook", () => lockBook(), "security_lock", undefined],
    ["reportActivity", () => reportActivity(), "security_activity", undefined],
    ["setIdleMinutes", () => setIdleMinutes(15), "security_set_idle_minutes", { minutes: 15 }],
    [
      "forgetDevice",
      () => forgetDevice("/b", true),
      "security_forget_device",
      { path: "/b", includeConvenience: true },
    ],
  ])("%s", async (_name, call, command, args) => {
    await call();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock.mock.calls[0]).toEqual(args === undefined ? [command] : [command, args]);
  });

  it("onLocked listens on the contract event and unwraps the payload", async () => {
    const unlisten = vi.fn();
    listenMock.mockResolvedValue(unlisten);
    const handler = vi.fn();
    const result = await onLocked(handler);
    expect(result).toBe(unlisten);
    expect(listenMock.mock.calls[0][0]).toBe(LOCKED_EVENT);
    expect(LOCKED_EVENT).toBe("security://locked");
    listenMock.mock.calls[0][1]({ payload: { reason: "idle" } });
    expect(handler).toHaveBeenCalledWith({ reason: "idle" });
  });
});
