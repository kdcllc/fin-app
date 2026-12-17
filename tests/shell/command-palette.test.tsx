// @vitest-environment jsdom
import React, { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { LedgerAccount, Repositories } from "../../src/core";
import { CommandPalette } from "../../src/shell/CommandPalette";
import { Sidebar } from "../../src/shell/Sidebar";
import { useShortcuts } from "../../src/shell/use-shortcuts";

const acct = (
  id: number,
  name: string,
  parent_id: number | null,
  extra: Partial<LedgerAccount> = {},
): LedgerAccount => ({
  id,
  name,
  type: "ASSET",
  subtype: null,
  parent_id,
  placeholder: false,
  system_role: null,
  last4: null,
  gnucash_guid: null,
  archived: false,
  ...extra,
});

const accounts = [
  acct(1, "Assets", null, { placeholder: true }),
  acct(2, "Checking", 1),
  acct(3, "Savings", 1),
  acct(4, "Old Account", 1, { archived: true }),
];

function makeRepos(fail = false) {
  return {
    ledger: {
      listAccounts: vi.fn(async () => {
        if (fail) throw new Error("db down");
        return accounts;
      }),
      sumSplitsByAccount: vi.fn(async () => []),
    },
  } as unknown as Repositories;
}

const onSelectPage = vi.fn();
const onOpenRegister = vi.fn();

function Host({ repos = makeRepos() }: { repos?: Repositories }) {
  const [open, setOpen] = useState(false);
  useShortcuts({ activeTabId: "page", dispatch: () => {}, onOpenPalette: () => setOpen(true) });
  return (
    <>
      <Sidebar
        activePageId="dashboard"
        collapsed={false}
        bookMode="local"
        onSelectPage={() => {}}
        onToggleCollapsed={() => {}}
        onOpenSearch={() => setOpen(true)}
      />
      <CommandPalette
        open={open}
        repos={repos}
        onClose={() => setOpen(false)}
        onSelectPage={onSelectPage}
        onOpenRegister={onOpenRegister}
      />
    </>
  );
}

afterEach(() => {
  cleanup();
  onSelectPage.mockClear();
  onOpenRegister.mockClear();
});

const combo = () => screen.findByRole("combobox", { name: "Search pages and accounts" });

describe("command palette", () => {
  it("opens on Ctrl+K and Cmd+K", async () => {
    render(<Host />);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(await combo()).toBeTruthy();
    cleanup();
    render(<Host />);
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(await combo()).toBeTruthy();
  });

  it("opens from the sidebar Search button", async () => {
    const user = userEvent.setup();
    render(<Host />);
    const button = screen.getByRole("button", { name: "Search pages and accounts" });
    expect(button.textContent).toContain("Ctrl+K");
    await user.click(button);
    expect(await combo()).toBeTruthy();
    expect(screen.getByText(/Ctrl\+W closes tab/)).toBeTruthy();
  });

  it("lists pages then postable non-archived accounts by full path", async () => {
    render(<Host />);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await screen.findByRole("option", { name: "Assets:Checking" });
    const names = screen
      .getAllByRole("option")
      .map((o) => o.querySelector(".palette__label")?.textContent);
    expect(names.slice(0, 2)).toEqual(["Dashboard", "Accounts"]);
    expect(names.slice(-2)).toEqual(["Assets:Checking", "Assets:Savings"]);
    expect(names).not.toContain("Assets");
    expect(names).not.toContain("Assets:Old Account");
  });

  it("lists Help and Settings as the last two pages and selects Help", async () => {
    const user = userEvent.setup();
    render(<Host />);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await screen.findByRole("option", { name: "Assets:Checking" });
    const names = screen
      .getAllByRole("option")
      .map((o) => o.querySelector(".palette__label")?.textContent);
    const settings = names.indexOf("Settings");
    expect(names[settings - 1]).toBe("Help");
    await user.click(screen.getByRole("option", { name: "Help" }));
    expect(onSelectPage).toHaveBeenCalledWith("help");
  });

  it("filters case-insensitively and shows an empty message", async () => {
    const user = userEvent.setup();
    render(<Host />);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await combo();
    await screen.findByRole("option", { name: "Assets:Savings" });
    await user.type(input, "SAVI");
    expect(screen.getAllByRole("option")).toHaveLength(1);
    await user.clear(input);
    await user.type(input, "zzz");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByRole("status").textContent).toContain("No pages or accounts match");
    expect(input.getAttribute("aria-expanded")).toBe("false");
  });

  it("shows a loading row while accounts load and no empty message until they arrive", async () => {
    const user = userEvent.setup();
    let release: () => void = () => {};
    const repos = makeRepos();
    (repos.ledger.listAccounts as ReturnType<typeof vi.fn>).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(accounts);
        }),
    );
    render(<Host repos={repos} />);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await combo();
    expect(screen.getByRole("status").textContent).toBe("Loading accounts…");
    expect(screen.getByRole("option", { name: "Dashboard" })).toBeTruthy();
    await user.type(input, "savings");
    expect(screen.queryByText(/No pages or accounts match/)).toBeNull();
    release();
    expect(await screen.findByRole("option", { name: "Assets:Savings" })).toBeTruthy();
    expect(screen.queryByText("Loading accounts…")).toBeNull();
  });

  it("Up/Down move the active option and Enter opens an account register", async () => {
    const user = userEvent.setup();
    render(<Host />);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await combo();
    await user.type(input, "assets:");
    await screen.findByRole("option", { name: "Assets:Savings" });
    const first = screen.getAllByRole("option")[0];
    expect(input.getAttribute("aria-activedescendant")).toBe(first.id);
    expect(input.getAttribute("aria-controls")).toBe(screen.getByRole("listbox").id);
    await user.keyboard("{ArrowDown}");
    const second = screen.getAllByRole("option")[1];
    expect(input.getAttribute("aria-activedescendant")).toBe(second.id);
    expect(second.getAttribute("aria-selected")).toBe("true");
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(input.getAttribute("aria-activedescendant")).toBe(second.id);
    await user.keyboard("{Enter}");
    expect(onOpenRegister).toHaveBeenCalledWith(3);
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
  });

  it("Enter on a page selects it", async () => {
    const user = userEvent.setup();
    render(<Host />);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await combo();
    await user.type(input, "report");
    await user.keyboard("{Enter}");
    expect(onSelectPage).toHaveBeenCalledWith("reports");
  });

  it("a click selects an option", async () => {
    const user = userEvent.setup();
    render(<Host />);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await user.click(await screen.findByRole("option", { name: "Assets:Checking" }));
    expect(onOpenRegister).toHaveBeenCalledWith(2);
  });

  it("Esc closes and returns focus to the opener", async () => {
    const user = userEvent.setup();
    render(<Host />);
    const button = screen.getByRole("button", { name: "Search pages and accounts" });
    await user.click(button);
    await combo();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
    expect(document.activeElement).toBe(button);
  });

  it("still lists pages and shows an alert when accounts fail to load", async () => {
    render(<Host repos={makeRepos(true)} />);
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("db down");
    expect(screen.getByRole("option", { name: "Dashboard" })).toBeTruthy();
  });
});
