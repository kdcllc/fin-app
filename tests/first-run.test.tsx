// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
const dialogOpenMock = vi.fn<(options: unknown) => Promise<string | null>>(
  async () => "/mnt/share",
);

const appConfigDirMock = vi.fn<() => Promise<string>>(async () => "/home/test/.config/fin-app/");

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (options: unknown) => dialogOpenMock(options),
}));
vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: () => appConfigDirMock(),
  join: async (a: string, b: string) => `${a}/${b}`,
}));

import { FirstRun } from "../src/FirstRun";
import { PlaceholderPage } from "../src/pages/PlaceholderPage";

describe("FirstRun", () => {
  beforeEach(() => {
    dialogOpenMock.mockClear();
    appConfigDirMock.mockReset();
    appConfigDirMock.mockImplementation(async () => "/home/test/.config/fin-app/");
  });
  afterEach(cleanup);

  it("hides the shared button without onChooseShared", () => {
    render(<FirstRun onChoose={vi.fn(async () => {})} />);
    expect(screen.queryByRole("button", { name: /Open a shared book/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Choose a folder…" })).toBeTruthy();
  });

  it("shows Reopen shared book only when a last shared path is set", async () => {
    const onChooseShared = vi.fn<(p: string) => Promise<void>>(async () => {});
    const { unmount } = render(
      <FirstRun onChoose={vi.fn(async () => {})} onChooseShared={onChooseShared} />,
    );
    expect(screen.queryByRole("button", { name: "Reopen shared book" })).toBeNull();
    unmount();
    render(
      <FirstRun
        onChoose={vi.fn(async () => {})}
        onChooseShared={onChooseShared}
        lastSharedPath="/mnt/invented/fin-app.db"
      />,
    );
    expect(screen.getByText("/mnt/invented/fin-app.db")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Reopen shared book" }));
    await waitFor(() => expect(onChooseShared).toHaveBeenCalledWith("/mnt/invented/fin-app.db"));
  });

  it("announces Opening your book… while the choice is pending", async () => {
    let finish!: () => void;
    const onChoose = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    render(<FirstRun onChoose={onChoose} />);
    await userEvent.click(screen.getByRole("button", { name: "Choose a folder…" }));
    const status = await screen.findByRole("status");
    expect(status.textContent).toBe("Opening your book…");
    finish();
  });

  it("passes <dir>/fin-app.db to onChooseShared", async () => {
    const onChooseShared = vi.fn<(p: string) => Promise<void>>(async () => {});
    render(<FirstRun onChoose={vi.fn(async () => {})} onChooseShared={onChooseShared} />);
    await userEvent.click(screen.getByRole("button", { name: "Open a shared book…" }));
    await waitFor(() => expect(onChooseShared).toHaveBeenCalledWith("/mnt/share/fin-app.db"));
    expect(dialogOpenMock).toHaveBeenCalledWith({
      directory: true,
      title: "Choose the shared folder",
    });
    expect(screen.getByText(/Only one computer can make changes at a time/)).toBeTruthy();
  });

  it("existing buttons still call onChoose", async () => {
    const onChoose = vi.fn<(p: string) => Promise<void>>(async () => {});
    render(<FirstRun onChoose={onChoose} onChooseShared={vi.fn(async () => {})} />);
    await userEvent.click(screen.getByRole("button", { name: "Choose a folder…" }));
    await waitFor(() => expect(onChoose).toHaveBeenCalledWith("/mnt/share/fin-app.db"));
    cleanup();
    const onChoose2 = vi.fn<(p: string) => Promise<void>>(async () => {});
    render(<FirstRun onChoose={onChoose2} />);
    const keep = screen.getByRole("button", { name: "Keep the current location" });
    await waitFor(() => expect((keep as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(keep);
    await waitFor(() =>
      expect(onChoose2).toHaveBeenCalledWith("/home/test/.config/fin-app//fin-app.db"),
    );
  });

  it("renders a single h1 card with the explanatory text and current location", async () => {
    render(<FirstRun onChoose={vi.fn(async () => {})} />);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1, name: "Welcome to fin-app" })).toBeTruthy();
    expect(screen.getByText(/If a book file already exists in the folder you pick/)).toBeTruthy();
    expect(await screen.findByText("/home/test/.config/fin-app/")).toBeTruthy();
  });

  it("says what happens after choosing a folder", () => {
    render(<FirstRun onChoose={vi.fn(async () => {})} />);
    expect(screen.getByText(/add your accounts and import your data/)).toBeTruthy();
    expect(screen.getByText(/Help page in the sidebar/)).toBeTruthy();
  });

  it("shows an onChoose failure as an alert and re-enables the buttons", async () => {
    const onChoose = vi.fn<(p: string) => Promise<void>>(async () => {
      throw new Error("cannot open book");
    });
    render(<FirstRun onChoose={onChoose} />);
    await userEvent.click(screen.getByRole("button", { name: "Choose a folder…" }));
    expect((await screen.findByRole("alert")).textContent).toBe("cannot open book");
    expect(
      (screen.getByRole("button", { name: "Choose a folder…" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("shows an onChooseShared failure as an alert", async () => {
    const onChooseShared = vi.fn<(p: string) => Promise<void>>(async () => {
      throw new Error("share offline");
    });
    render(<FirstRun onChoose={vi.fn(async () => {})} onChooseShared={onChooseShared} />);
    await userEvent.click(screen.getByRole("button", { name: "Open a shared book…" }));
    expect((await screen.findByRole("alert")).textContent).toBe("share offline");
  });

  it("disables Keep the current location when appConfigDir rejects", async () => {
    appConfigDirMock.mockRejectedValue(new Error("no config dir"));
    render(<FirstRun onChoose={vi.fn(async () => {})} />);
    await waitFor(() => expect(appConfigDirMock).toHaveBeenCalled());
    const keep = screen.getByRole("button", { name: "Keep the current location" });
    expect((keep as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/Current location:/)).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Choose a folder…" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("disables the buttons while onChoose is pending", async () => {
    let resolve: () => void = () => {};
    const onChoose = vi.fn<(p: string) => Promise<void>>(
      () => new Promise<void>((r) => (resolve = r)),
    );
    render(<FirstRun onChoose={onChoose} onChooseShared={vi.fn(async () => {})} />);
    const choose = screen.getByRole("button", { name: "Choose a folder…" }) as HTMLButtonElement;
    expect(choose.disabled).toBe(false);
    await userEvent.click(choose);
    await waitFor(() => expect(onChoose).toHaveBeenCalled());
    for (const name of ["Choose a folder…", "Keep the current location", "Open a shared book…"]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
    resolve();
  });

  it("does nothing when the folder picker is cancelled", async () => {
    dialogOpenMock.mockResolvedValueOnce(null);
    const onChoose = vi.fn<(p: string) => Promise<void>>(async () => {});
    render(<FirstRun onChoose={onChoose} />);
    await userEvent.click(screen.getByRole("button", { name: "Choose a folder…" }));
    expect(onChoose).not.toHaveBeenCalled();
  });
});

describe("PlaceholderPage", () => {
  afterEach(cleanup);

  it("shows the title as h1, the blurb and the milestone note", () => {
    render(<PlaceholderPage title="Budgets" blurb="Plan your spending." />);
    expect(screen.getByRole("heading", { level: 1, name: "Budgets" })).toBeTruthy();
    expect(screen.getByText("Plan your spending.")).toBeTruthy();
    expect(screen.getByText("Coming in a later milestone.")).toBeTruthy();
  });
});
