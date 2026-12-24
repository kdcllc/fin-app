// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Sidebar, type SidebarProps } from "../../src/shell/Sidebar";
import { OPEN_GROUPS_STORAGE_KEY } from "../../src/shell/sidebar-state";

function props(extra: Partial<SidebarProps> = {}): SidebarProps {
  return {
    activePageId: null,
    collapsed: false,
    bookMode: "local",
    onSelectPage: vi.fn(),
    onToggleCollapsed: vi.fn(),
    onOpenSearch: vi.fn(),
    ...extra,
  };
}

const nav = () => screen.getByRole("navigation", { name: "Main" });
const toggle = (group: string) => within(nav()).getByRole("button", { name: `${group} section` });
const link = (name: string) => within(nav()).queryByRole("button", { name });

beforeEach(() => {
  // The real first run: the shared test setup opens every group, so start from nothing saved.
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("sidebar groups", () => {
  it("opens Overview and Books on first run and keeps the other groups closed", () => {
    render(<Sidebar {...props()} />);
    expect(toggle("Overview").getAttribute("aria-expanded")).toBe("true");
    expect(toggle("Books").getAttribute("aria-expanded")).toBe("true");
    expect(link("Dashboard")).not.toBeNull();
    expect(link("Payments")).not.toBeNull();
    for (const group of ["Bills & insurance", "Insights", "Data"]) {
      expect(toggle(group).getAttribute("aria-expanded")).toBe("false");
    }
    expect(link("Reports")).toBeNull();
    expect(link("Bills Grid")).toBeNull();
    expect(link("Import")).toBeNull();
  });

  it("opens and closes a group on click and remembers the choice", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<Sidebar {...props()} />);
    await user.click(toggle("Insights"));
    expect(toggle("Insights").getAttribute("aria-expanded")).toBe("true");
    expect(link("Reports")).not.toBeNull();
    await user.click(toggle("Books"));
    expect(link("Payments")).toBeNull();

    const saved = JSON.parse(window.localStorage.getItem(OPEN_GROUPS_STORAGE_KEY) ?? "[]");
    expect(new Set(saved)).toEqual(new Set(["Overview", "Insights"]));

    unmount();
    render(<Sidebar {...props()} />);
    expect(link("Reports")).not.toBeNull();
    expect(link("Payments")).toBeNull();
  });

  it("opens the group of the current page, also when the page changes", () => {
    const { rerender } = render(<Sidebar {...props({ activePageId: "reports" })} />);
    expect(toggle("Insights").getAttribute("aria-expanded")).toBe("true");
    expect(link("Reports")?.getAttribute("aria-current")).toBe("page");

    rerender(<Sidebar {...props({ activePageId: "import" })} />);
    expect(toggle("Data").getAttribute("aria-expanded")).toBe("true");
    expect(link("Import")?.getAttribute("aria-current")).toBe("page");
  });

  it("keeps Help and Settings outside the scrolling list", () => {
    render(<Sidebar {...props()} />);
    const footer = nav().querySelector(".sidebar__footer");
    const list = nav().querySelector(".sidebar__nav");
    expect(footer).not.toBeNull();
    for (const name of ["Help", "Settings"]) {
      const item = within(nav()).getByRole("button", { name });
      expect(footer?.contains(item)).toBe(true);
      expect(list?.contains(item)).toBe(false);
    }
  });

  it("shows every page icon in the icon-only sidebar, without group toggles", () => {
    render(<Sidebar {...props({ collapsed: true })} />);
    expect(within(nav()).queryByRole("button", { name: "Insights section" })).toBeNull();
    expect(link("Reports")).not.toBeNull();
    expect(link("Bills Grid")).not.toBeNull();
  });
});
