// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { SharedBookStatus } from "../src/shared-book";
const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async () => undefined);

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

import { SharedStatusBar } from "../src/SharedStatusBar";

const status = (patch: Partial<SharedBookStatus> = {}): SharedBookStatus => ({
  mode: "shared",
  sharedPath: "/share/fin-app.db",
  localPath: "/local/copy.db",
  state: "saved",
  lastWriteBackUnix: null,
  readOnlyReason: null,
  lockHolder: null,
  lastError: null,
  conflictCopyPath: null,
  conflictCopyReason: null,
  ...patch,
});

describe("SharedStatusBar", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows the status label", () => {
    render(<SharedStatusBar initialStatus={status({ state: "unsaved" })} />);
    expect(screen.getByText("Shared · unsaved changes")).toBeTruthy();
  });

  it("explains a shared file that was replaced outside fin-app", () => {
    render(
      <SharedStatusBar
        initialStatus={status({
          conflictCopyPath: "/share/conflicts/fin-app-x.db",
          conflictCopyReason: "shared_replaced",
        })}
      />,
    );
    expect(
      screen.getByText(
        /The shared book was replaced outside fin-app\. This computer.s last saved copy was kept in \/share\/conflicts\/fin-app-x\.db\./,
      ),
    ).toBeTruthy();
  });

  it("keeps the unsaved-changes message for lock loss, with or without a reason", () => {
    for (const reason of ["unsaved_changes", null] as const) {
      const { unmount } = render(
        <SharedStatusBar
          initialStatus={status({
            state: "lock_lost",
            conflictCopyPath: "/share/conflicts/c.db",
            conflictCopyReason: reason,
          })}
        />,
      );
      expect(
        screen.getByText(/Your unsaved changes were kept in \/share\/conflicts\/c\.db/),
      ).toBeTruthy();
      expect(screen.queryByText(/replaced outside fin-app/)).toBeNull();
      unmount();
    }
  });

  it("labels the button Saving… while a save is pending", async () => {
    let finish!: (v: unknown) => void;
    invokeMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(<SharedStatusBar initialStatus={status({ state: "unsaved" })} />);
    fireEvent.click(screen.getByRole("button", { name: "Save to share" }));
    const busy = await screen.findByRole("button", { name: "Saving…" });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      finish(status({ state: "saved" }));
    });
    expect(await screen.findByRole("button", { name: "Save to share" })).toBeTruthy();
  });

  it("shows the read-only banner with the reason", () => {
    render(
      <SharedStatusBar
        initialStatus={status({ state: "read_only", readOnlyReason: "in use on Desk" })}
      />,
    );
    expect(screen.getByText("Read-only: in use on Desk. Changes can't be saved.")).toBeTruthy();
  });

  it("shows a plain read-only banner when the reason is null or empty", () => {
    const { unmount } = render(
      <SharedStatusBar initialStatus={status({ state: "read_only", readOnlyReason: null })} />,
    );
    expect(screen.getByText("Read-only. Changes can't be saved.")).toBeTruthy();
    expect(screen.getByText("Read-only")).toBeTruthy();
    unmount();
    render(<SharedStatusBar initialStatus={status({ state: "read_only", readOnlyReason: "" })} />);
    expect(screen.getByText("Read-only. Changes can't be saved.")).toBeTruthy();
    expect(screen.getByText("Read-only")).toBeTruthy();
  });

  it("keeps advancing the saved-minutes label while status polls fail", async () => {
    vi.useFakeTimers();
    const t0 = new Date("2026-01-01T00:00:00Z");
    vi.setSystemTime(t0);
    invokeMock.mockRejectedValue(new Error("unreachable"));
    render(
      <SharedStatusBar initialStatus={status({ lastWriteBackUnix: t0.getTime() / 1000 - 120 })} />,
    );
    expect(screen.getByText("Shared · saved 2 min ago")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(screen.getByText("Shared · saved 5 min ago")).toBeTruthy();
  });

  it("shows the lock-lost banner with the conflict copy path when set", () => {
    render(
      <SharedStatusBar
        initialStatus={status({ state: "lock_lost", conflictCopyPath: "/share/conflicts/a.db" })}
      />,
    );
    const banner = screen.getByText(/Another computer took over the shared book/);
    expect(banner.textContent).toContain("This window is now read-only.");
    expect(banner.textContent).toContain("Your unsaved changes were kept in /share/conflicts/a.db");
  });

  it("omits the kept-in sentence when no conflict copy exists", () => {
    render(<SharedStatusBar initialStatus={status({ state: "lock_lost" })} />);
    expect(screen.getByText(/Another computer took over/).textContent).not.toContain("kept in");
  });

  it("shows the conflict banner", () => {
    render(<SharedStatusBar initialStatus={status({ state: "conflict" })} />);
    expect(
      screen.getByText(
        "The shared book changed on another computer; your changes were not saved. Restart fin-app to choose which version to keep.",
      ),
    ).toBeTruthy();
  });

  it("shows the share-unreachable banner", () => {
    render(<SharedStatusBar initialStatus={status({ state: "share_unreachable" })} />);
    expect(
      screen.getByText(
        "The shared folder can't be reached. Changes are kept on this computer and saved when it is back.",
      ),
    ).toBeTruthy();
  });

  it("shows no banner for saved and unsaved states", () => {
    for (const state of ["saved", "unsaved"] as const) {
      const { unmount } = render(<SharedStatusBar initialStatus={status({ state })} />);
      expect(screen.getAllByRole("status")).toHaveLength(1);
      expect(screen.queryByRole("alert")).toBeNull();
      unmount();
    }
  });

  it("shows lastError muted when present", () => {
    render(<SharedStatusBar initialStatus={status({ lastError: "write-back failed" })} />);
    const el = screen.getByText("write-back failed");
    expect(el.className).toContain("muted");
  });

  it("disables Save to share for read_only and lock_lost, enables otherwise", () => {
    for (const state of ["read_only", "lock_lost"] as const) {
      const { unmount } = render(<SharedStatusBar initialStatus={status({ state })} />);
      expect(
        (screen.getByRole("button", { name: "Save to share" }) as HTMLButtonElement).disabled,
      ).toBe(true);
      unmount();
    }
    for (const state of ["saved", "unsaved", "conflict", "share_unreachable"] as const) {
      const { unmount } = render(<SharedStatusBar initialStatus={status({ state })} />);
      expect(
        (screen.getByRole("button", { name: "Save to share" }) as HTMLButtonElement).disabled,
      ).toBe(false);
      unmount();
    }
  });

  it("Save to share calls shared_book_save, disables while saving, and shows the new status", async () => {
    let resolveSave: (s: SharedBookStatus) => void = () => {};
    invokeMock.mockImplementation(
      (cmd: string) =>
        new Promise((resolve) => {
          if (cmd === "shared_book_save") resolveSave = resolve as (s: SharedBookStatus) => void;
        }),
    );
    render(<SharedStatusBar initialStatus={status({ state: "unsaved" })} />);
    const button = screen.getByRole("button", { name: "Save to share" }) as HTMLButtonElement;

    fireEvent.click(button);

    expect(invokeMock).toHaveBeenCalledWith("shared_book_save", undefined);
    expect(button.disabled).toBe(true);
    await act(async () => {
      resolveSave(status({ state: "saved", lastWriteBackUnix: Date.now() / 1000 }));
    });
    expect(screen.getByText("Shared · saved just now")).toBeTruthy();
    expect(button.disabled).toBe(false);
  });

  it("shows a save failure", async () => {
    invokeMock.mockRejectedValue(new Error("disk full"));
    render(<SharedStatusBar initialStatus={status({ state: "unsaved" })} />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save to share" }));
    });

    expect(screen.getByRole("alert").textContent).toBe("disk full");
  });

  it("announces the state through a live region with an icon and a text label", () => {
    render(<SharedStatusBar initialStatus={status({ state: "share_unreachable" })} />);
    const live = screen.getAllByRole("status")[0];
    expect(live.textContent).toBe("Share unreachable — working locally");
    expect(live.querySelector("svg")).not.toBeNull();
    expect(live.querySelector("[aria-hidden='true']")).not.toBeNull();
  });

  it("renders state banners as polite status regions", () => {
    render(<SharedStatusBar initialStatus={status({ state: "conflict" })} />);
    expect(screen.getAllByRole("status")).toHaveLength(2);
  });

  it("refreshes the status and label on the 15 s poll and stops on unmount", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const writeBack = Date.now() / 1000;
    invokeMock.mockResolvedValue(status({ state: "saved", lastWriteBackUnix: writeBack }));
    const { unmount } = render(
      <SharedStatusBar initialStatus={status({ state: "saved", lastWriteBackUnix: writeBack })} />,
    );
    expect(screen.getByText("Shared · saved just now")).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(14_999);
    });
    expect(invokeMock).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(invokeMock).toHaveBeenCalledWith("shared_book_status", undefined);
    expect(screen.getByText("Shared · saved just now")).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000 * 8);
    });
    expect(screen.getByText("Shared · saved 2 min ago")).toBeTruthy();

    invokeMock.mockResolvedValue(status({ state: "conflict" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(screen.getByText("Conflict — not saved to the share")).toBeTruthy();

    unmount();
    invokeMock.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
