// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
const dialogOpenMock = vi.fn<(options: unknown) => Promise<string | null>>(
  async () => "/mnt/share",
);

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (options: unknown) => dialogOpenMock(options),
}));
vi.mock("@tauri-apps/api/path", () => ({
  appConfigDir: async () => "/home/test/.config/fin-app/",
  join: async (a: string, b: string) => `${a}/${b}`,
}));

import { FirstRun } from "../src/FirstRun";

describe("FirstRun", () => {
  beforeEach(() => {
    dialogOpenMock.mockClear();
  });
  afterEach(cleanup);

  it("hides the shared button without onChooseShared", () => {
    render(<FirstRun onChoose={vi.fn(async () => {})} />);
    expect(screen.queryByRole("button", { name: /Open a shared book/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Choose a folder…" })).toBeTruthy();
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
});
