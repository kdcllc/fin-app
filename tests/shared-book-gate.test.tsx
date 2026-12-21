// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args: unknown) => invokeMock(cmd, args),
}));

import { SharedBookGate } from "../src/SharedBookGate";

const PATH = "/mnt/share/fin-app.db";
const NOW = Math.floor(Date.now() / 1000);

function lock(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    lockId: "abc",
    computer: "OFFICE-PC",
    user: "sam",
    appVersion: "0.4.0",
    pid: 42,
    openedAtUnix: NOW - 3600,
    heartbeatAtUnix: NOW - 30,
    ...overrides,
  };
}

function probe(overrides: Record<string, unknown> = {}) {
  return {
    sharedPath: PATH,
    reachable: true,
    exists: true,
    lock: null,
    lockStale: false,
    lockIsOwnComputer: false,
    local: { kind: "none" },
    hasLocalCopy: false,
    openHere: false,
    ...overrides,
  };
}

const RESULT = {
  localPath: "/home/test/cache/fin-app.db",
  status: {
    mode: "shared",
    sharedPath: PATH,
    localPath: "/home/test/cache/fin-app.db",
    state: "saved",
    lastWriteBackUnix: null,
    readOnlyReason: null,
    lockHolder: null,
    lastError: null,
    conflictCopyPath: null,
    conflictCopyReason: null,
  },
};

let probes: unknown[];
let openError: string | null;

function openCalls() {
  return invokeMock.mock.calls.filter((c) => c[0] === "shared_book_open").map((c) => c[1]);
}

function setup() {
  const onOpened = vi.fn<(r: unknown) => Promise<void>>(async () => {});
  const onChooseAnotherBook = vi.fn();
  render(
    <SharedBookGate
      sharedPath={PATH}
      onOpened={onOpened as never}
      onChooseAnotherBook={onChooseAnotherBook}
    />,
  );
  return { onOpened, onChooseAnotherBook };
}

const click = async (name: string | RegExp) =>
  userEvent.click(await screen.findByRole("button", { name }));

describe("SharedBookGate", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    probes = [probe()];
    openError = null;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "shared_book_probe") {
        return probes.length > 1 ? probes.shift() : probes[0];
      }
      if (cmd === "shared_book_open") {
        if (openError !== null) throw openError;
        return RESULT;
      }
      throw new Error(`unexpected ${cmd}`);
    });
  });
  afterEach(cleanup);

  it("opens directly with write when nothing is in the way, passing the result", async () => {
    const { onOpened } = setup();
    expect(screen.getByText("Checking the shared folder…")).toBeTruthy();
    await waitFor(() => expect(onOpened).toHaveBeenCalledWith(RESULT));
    expect(openCalls()).toEqual([{ path: PATH, intent: "write", recovery: null }]);
  });

  it("openHere opens with write without recovery or lock screens", async () => {
    probes = [
      probe({
        openHere: true,
        lock: lock(),
        lockIsOwnComputer: true,
        local: { kind: "unsaved", sharedUnchanged: true, localModifiedUnix: NOW },
      }),
    ];
    const { onOpened } = setup();
    await waitFor(() => expect(onOpened).toHaveBeenCalledWith(RESULT));
    expect(openCalls()).toEqual([{ path: PATH, intent: "write", recovery: null }]);
  });

  it("unreachable: Retry re-probes, local copy button only with hasLocalCopy", async () => {
    probes = [probe({ reachable: false })];
    const { onChooseAnotherBook } = setup();
    await screen.findByText("The shared folder can't be reached");
    expect(screen.queryByRole("button", { name: /last local copy/ })).toBeNull();
    await click("Retry");
    await waitFor(() =>
      expect(invokeMock.mock.calls.filter((c) => c[0] === "shared_book_probe")).toHaveLength(2),
    );
    await click("Choose another book");
    expect(onChooseAnotherBook).not.toHaveBeenCalled();
    await click("Leave");
    expect(onChooseAnotherBook).toHaveBeenCalled();
  });

  it("Choose another book asks first and Cancel keeps the gate", async () => {
    probes = [probe({ reachable: false })];
    const { onChooseAnotherBook } = setup();
    await screen.findByText("The shared folder can't be reached");
    await click("Choose another book");
    expect(screen.getByText(/Leave the shared book at/).textContent).toContain(PATH);
    expect(screen.getByText(/Settings → Shared book/)).toBeTruthy();
    await click("Cancel");
    expect(onChooseAnotherBook).not.toHaveBeenCalled();
    expect(screen.getByText("The shared folder can't be reached")).toBeTruthy();
  });

  it("unreachable with a local copy opens it read-only", async () => {
    probes = [probe({ reachable: false, hasLocalCopy: true })];
    const { onOpened } = setup();
    await click("Open the last local copy (read-only)");
    await waitFor(() => expect(onOpened).toHaveBeenCalled());
    expect(openCalls()).toEqual([{ path: PATH, intent: "local_copy_read_only", recovery: null }]);
  });

  it("missing without a local copy: create requires the confirm", async () => {
    probes = [probe({ exists: false })];
    const { onOpened } = setup();
    await screen.findByText(/No book was found at/);
    await click("Create a new shared book here");
    expect(openCalls()).toEqual([]);
    await screen.findByText("Create a new, empty shared book in this folder?");
    await click("Cancel");
    await click("Create a new shared book here");
    await click("Create");
    await waitFor(() => expect(onOpened).toHaveBeenCalled());
    expect(openCalls()).toEqual([{ path: PATH, intent: "write", recovery: null }]);
  });

  it("missing with a local copy offers no create button", async () => {
    probes = [probe({ exists: false, hasLocalCopy: true })];
    setup();
    await screen.findByText(/but this computer has a copy of it/);
    expect(screen.queryByRole("button", { name: /Create/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /last local copy/ })).toBeTruthy();
  });

  it("another computer's fresh lock with unsaved changes shows the lock screen only", async () => {
    probes = [
      probe({
        lock: lock(),
        local: { kind: "unsaved", sharedUnchanged: true, localModifiedUnix: NOW },
      }),
    ];
    setup();
    await screen.findByText(/The shared book is open on OFFICE-PC \(sam\)/);
    expect(screen.queryByRole("button", { name: "Save my changes to the share" })).toBeNull();
    expect(openCalls()).toEqual([]);
    expect((screen.getByRole("button", { name: "Take over" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      screen.getByText("Available when the other computer has been inactive for 10 minutes"),
    ).toBeTruthy();
  });

  it("Open read-only sends read_only", async () => {
    probes = [probe({ lock: lock() })];
    const { onOpened } = setup();
    await click("Open read-only");
    await waitFor(() => expect(onOpened).toHaveBeenCalled());
    expect(openCalls()).toEqual([{ path: PATH, intent: "read_only", recovery: null }]);
  });

  it.each([
    ["stale", { lockStale: true }],
    ["own computer", { lockIsOwnComputer: true }],
  ])("take over enabled for %s lock, needs warning, sends take_over", async (_n, extra) => {
    probes = [probe({ lock: lock(), ...extra })];
    const { onOpened } = setup();
    await screen.findByText(/The shared book is open on/);
    await click("Take over");
    expect(openCalls()).toEqual([]);
    await screen.findByText(/Taking over can lose unsaved work on/);
    await click("Cancel");
    expect(openCalls()).toEqual([]);
    await click("Take over");
    await click("Take over");
    await waitFor(() => expect(onOpened).toHaveBeenCalled());
    expect(openCalls()).toEqual([{ path: PATH, intent: "take_over", recovery: null }]);
  });

  it("lock Retry re-probes", async () => {
    probes = [probe({ lock: lock() }), probe()];
    const { onOpened } = setup();
    await click("Retry");
    await waitFor(() => expect(onOpened).toHaveBeenCalled());
  });

  it("recovery sharedUnchanged, no lock: save sends write_back_local without warning", async () => {
    probes = [probe({ local: { kind: "unsaved", sharedUnchanged: true, localModifiedUnix: NOW } })];
    const { onOpened } = setup();
    await screen.findByText(/This computer has changes that were not saved to the share/);
    expect(screen.queryByText(/kept as a copy in the conflicts folder/)).toBeNull();
    await click("Save my changes to the share");
    await waitFor(() => expect(onOpened).toHaveBeenCalled());
    expect(openCalls()).toEqual([{ path: PATH, intent: "write", recovery: "write_back_local" }]);
  });

  it("discard requires its confirm", async () => {
    probes = [probe({ local: { kind: "unsaved", sharedUnchanged: true, localModifiedUnix: NOW } })];
    const { onOpened } = setup();
    await click("Discard my changes");
    expect(openCalls()).toEqual([]);
    await screen.findByText(/Discard the unsaved changes on this computer\?/);
    await click("Discard");
    await waitFor(() => expect(onOpened).toHaveBeenCalled());
    expect(openCalls()).toEqual([{ path: PATH, intent: "write", recovery: "discard_local" }]);
  });

  it("recovery sharedUnchanged:false sends keep_local / keep_shared", async () => {
    probes = [
      probe({ local: { kind: "unsaved", sharedUnchanged: false, localModifiedUnix: NOW } }),
    ];
    setup();
    await screen.findByText(/changed on another computer after this computer's last save/);
    expect(screen.getByText(/kept as a copy in the conflicts folder/)).toBeTruthy();
    await click("Keep the shared version");
    await waitFor(() => expect(openCalls()).toHaveLength(1));
    expect(openCalls()[0]).toEqual({ path: PATH, intent: "write", recovery: "keep_shared" });
  });

  it("own lock + unsaved: holder line, warning, take_over with recovery; Cancel sends nothing", async () => {
    probes = [
      probe({
        lock: lock(),
        lockIsOwnComputer: true,
        local: { kind: "unsaved", sharedUnchanged: true, localModifiedUnix: NOW },
      }),
    ];
    const { onOpened } = setup();
    await screen.findByText(/The shared book is locked by OFFICE-PC \(sam\)/);
    await click("Save my changes to the share");
    await click("Cancel");
    expect(openCalls()).toEqual([]);
    await click("Save my changes to the share");
    await click("Take over");
    await waitFor(() => expect(onOpened).toHaveBeenCalled());
    expect(openCalls()).toEqual([
      { path: PATH, intent: "take_over", recovery: "write_back_local" },
    ]);
  });

  it("stale lock + unsaved changed: Keep my version -> warning -> take_over keep_local", async () => {
    probes = [
      probe({
        lock: lock(),
        lockStale: true,
        local: { kind: "unsaved", sharedUnchanged: false, localModifiedUnix: NOW },
      }),
    ];
    const { onOpened } = setup();
    await screen.findByText(/The shared book is locked by/);
    await click("Keep my version");
    await screen.findByText(/Taking over can lose unsaved work on/);
    await click("Take over");
    await waitFor(() => expect(onOpened).toHaveBeenCalled());
    expect(openCalls()).toEqual([{ path: PATH, intent: "take_over", recovery: "keep_local" }]);
  });

  it("shows backend errors inline and re-enables buttons", async () => {
    probes = [probe({ lock: lock() })];
    setup();
    openError = "disk full";
    await click("Open read-only");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("disk full");
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Retry" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
  });

  it("a lock-held error on write re-probes and shows the lock screen", async () => {
    probes = [probe(), probe({ lock: lock() })];
    openError = "the shared book is in use on OFFICE-PC (sam)";
    setup();
    await screen.findByText(/The shared book is open on OFFICE-PC/);
    expect(screen.getByRole("alert").textContent).toContain("in use on OFFICE-PC");
  });

  it("a take-over rejected with lock-held re-probes and shows the new holder", async () => {
    probes = [
      probe({ lock: lock(), lockStale: true }),
      probe({ lock: lock({ computer: "LAPTOP-2", user: "ana" }) }),
    ];
    openError = "the shared book is in use on LAPTOP-2 (ana)";
    setup();
    await click("Take over");
    await click("Take over");
    await screen.findByText(/The shared book is open on LAPTOP-2/);
    expect(invokeMock.mock.calls.filter((c) => c[0] === "shared_book_probe")).toHaveLength(2);
    expect(screen.getByRole("alert").textContent).toContain("in use on LAPTOP-2");
  });

  it("disables the take-over warning buttons while a call is in flight", async () => {
    probes = [probe({ lock: lock(), lockStale: true })];
    let resolveOpen: (v: unknown) => void = () => {};
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "shared_book_probe") return probes[0];
      if (cmd === "shared_book_open") {
        return new Promise((res) => {
          resolveOpen = res;
        });
      }
      throw new Error(`unexpected ${cmd}`);
    });
    const { onOpened } = setup();
    await click("Take over");
    await click("Take over");
    await waitFor(() => {
      for (const name of ["Take over", "Cancel"]) {
        expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
      }
    });
    await userEvent.click(screen.getByRole("button", { name: "Take over" }));
    expect(openCalls()).toHaveLength(1);
    resolveOpen(RESULT);
    await waitFor(() => expect(onOpened).toHaveBeenCalledWith(RESULT));
  });

  it("probe failure shows an alert with working Retry and Choose another book", async () => {
    let probeCount = 0;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "shared_book_probe") {
        probeCount += 1;
        throw "probe exploded";
      }
      throw new Error(`unexpected ${cmd}`);
    });
    const { onChooseAnotherBook } = setup();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("probe exploded");
    const retry = screen.getByRole("button", { name: "Retry" }) as HTMLButtonElement;
    const another = screen.getByRole("button", {
      name: "Choose another book",
    }) as HTMLButtonElement;
    expect(retry.disabled).toBe(false);
    expect(another.disabled).toBe(false);
    await userEvent.click(retry);
    await waitFor(() => expect(probeCount).toBe(2));
    await userEvent.click(await screen.findByRole("button", { name: "Choose another book" }));
    await userEvent.click(await screen.findByRole("button", { name: "Leave" }));
    expect(onChooseAnotherBook).toHaveBeenCalled();
  });

  it("openHere with a failing open shows an alert with working Retry", async () => {
    probes = [probe({ openHere: true })];
    openError = "cannot reattach";
    const { onChooseAnotherBook } = setup();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("cannot reattach");
    expect(
      (screen.getByRole("button", { name: "Choose another book" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    const retry = screen.getByRole("button", { name: "Retry" }) as HTMLButtonElement;
    expect(retry.disabled).toBe(false);
    await userEvent.click(retry);
    await waitFor(() =>
      expect(invokeMock.mock.calls.filter((c) => c[0] === "shared_book_probe")).toHaveLength(2),
    );
    expect(onChooseAnotherBook).not.toHaveBeenCalled();
  });

  it("re-opens automatically at most once after a lock-held failure, then waits for the user", async () => {
    probes = [probe()];
    let opens = 0;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "shared_book_probe") return probes[0];
      if (cmd === "shared_book_open") {
        opens += 1;
        // Bounded: if the gate ever loops, the 11th open hangs so the test fails on its
        // assertions instead of exhausting the worker's memory.
        if (opens > 10) return new Promise(() => {});
        throw "the shared book is in use on OFFICE-PC (sam)";
      }
      throw new Error(`unexpected ${cmd}`);
    });
    setup();
    await waitFor(() => expect(openCalls()).toHaveLength(2));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("in use on OFFICE-PC");
    await new Promise((res) => setTimeout(res, 100));
    expect(openCalls()).toHaveLength(2);
    expect(invokeMock.mock.calls.filter((c) => c[0] === "shared_book_probe")).toHaveLength(2);
  });
});
